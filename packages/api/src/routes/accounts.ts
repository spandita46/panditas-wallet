import type { FastifyInstance } from "fastify";
import { z } from "zod";
import {
  ACCOUNT_TYPES,
  createManualAccountSchema,
  updateBalanceSchema,
  type AccountBalancePoint,
} from "@panditas/shared";
import { prisma } from "../db.js";
import { requireAuth, requireRole } from "../auth.js";
import { toAccountDTO } from "../mappers.js";

const dayOfMonth = z.number().int().min(1).max(31).nullable().optional();

const updateAccountSchema = z.object({
  name: z.string().min(1).optional(),
  label: z.string().max(60).nullable().optional(),
  type: z.enum(ACCOUNT_TYPES).optional(),
  ownerUserId: z.string().nullable().optional(),
  isClosed: z.boolean().optional(),
  isTracked: z.boolean().optional(),
  // Dismisses the "New" badge — always stamped as "now" server-side, never
  // client-suppliable as an arbitrary date.
  acknowledgeNew: z.literal(true).optional(),
  // Manual bill-cycle config — meaningful for credit_card accounts only, but
  // not enforced here (harmless if set on another type; UI only offers it
  // for credit cards).
  statementDay: dayOfMonth,
  dueDay: dayOfMonth,
  suppressTransactionSync: z.boolean().optional(),
});

const mergeSchema = z.object({ intoAccountId: z.string().min(1) });

const withMergedInto = { institution: true, mergedInto: { select: { name: true, label: true } } } as const;

export async function accountRoutes(app: FastifyInstance): Promise<void> {
  // List accounts. Kids only ever see their own (piggy bank) accounts.
  app.get("/", { preHandler: requireAuth }, async (request) => {
    const user = request.user!;
    const where =
      user.role === "kid" ? { ownerUserId: user.id, isClosed: false } : { isClosed: false };
    const accounts = await prisma.account.findMany({
      where,
      include: withMergedInto,
      orderBy: [{ type: "asc" }, { name: "asc" }],
    });
    const pendingSums = await prisma.transaction.groupBy({
      by: ["accountId"],
      where: { pending: true, accountId: { in: accounts.map((a) => a.id) } },
      _sum: { amount: true },
    });
    const pendingByAccount = new Map(pendingSums.map((s) => [s.accountId, Number(s._sum.amount ?? 0)]));
    return accounts.map((a) => toAccountDTO(a, pendingByAccount.get(a.id) ?? 0));
  });

  // Create a manual account (Coinbase, cash, piggy bank, etc.). Admin-only config.
  app.post("/manual", { preHandler: requireRole("admin") }, async (request, reply) => {
    const parsed = createManualAccountSchema.safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: "Invalid input" });

    const account = await prisma.account.create({
      data: {
        name: parsed.data.name,
        type: parsed.data.type,
        currency: parsed.data.currency,
        currentBalance: parsed.data.currentBalance,
        ownerUserId: parsed.data.ownerUserId ?? null,
        isManual: true,
        lastSyncedAt: new Date(),
      },
      include: withMergedInto,
    });
    await prisma.balanceSnapshot.create({
      data: { accountId: account.id, balance: account.currentBalance },
    });
    return reply.code(201).send(toAccountDTO(account));
  });

  // Set an account's balance by hand (and snapshot it for history). Works on
  // any account: a manual one has no other source, and a synced one may have
  // lost its feed (e.g. a dropped SimpleFIN connection) while imports never
  // touch balances. For a synced account the as-of date is also recorded as
  // balanceAsOf, so sync's stale-balance guard won't let an older replayed
  // balance overwrite the correction, while a genuinely newer live sync still
  // takes over. Admin-only config.
  app.patch("/:id/balance", { preHandler: requireRole("admin") }, async (request, reply) => {
    const { id } = request.params as { id: string };
    const parsed = updateBalanceSchema.safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: "Invalid input" });

    const existing = await prisma.account.findUnique({ where: { id } });
    if (!existing) return reply.code(404).send({ error: "Account not found" });

    // A date-only as-of means "end of that day" so it isn't treated as older than
    // activity later that same day; never in the future.
    const now = new Date();
    let asOf = now;
    if (parsed.data.asOf) {
      const endOfDay = new Date(`${parsed.data.asOf}T23:59:59.000Z`);
      if (Number.isNaN(endOfDay.getTime())) return reply.code(400).send({ error: "Invalid date" });
      asOf = endOfDay > now ? now : endOfDay;
    }

    const account = await prisma.account.update({
      where: { id },
      data: {
        currentBalance: parsed.data.currentBalance,
        // lastSyncedAt is sync's own marker — only a manual account's "edit" counts as one.
        ...(existing.isManual ? { lastSyncedAt: now } : { balanceAsOf: asOf }),
      },
      include: withMergedInto,
    });
    await prisma.balanceSnapshot.create({
      data: { accountId: account.id, balance: account.currentBalance, capturedAt: asOf },
    });
    return toAccountDTO(account);
  });

  app.patch("/:id", { preHandler: requireRole("admin") }, async (request, reply) => {
    const { id } = request.params as { id: string };
    const parsed = updateAccountSchema.safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: "Invalid input" });

    const existing = await prisma.account.findUnique({ where: { id } });
    if (!existing) return reply.code(404).send({ error: "Account not found" });

    const { acknowledgeNew, ...rest } = parsed.data;
    const account = await prisma.account.update({
      where: { id },
      data: { ...rest, ...(acknowledgeNew && { newAcknowledgedAt: new Date() }) },
      include: withMergedInto,
    });
    return toAccountDTO(account);
  });

  // Mark this account as the same real-world entity as `intoAccountId` — the
  // fix for a SimpleFIN reconnect producing a duplicate account. Same
  // institution only; merges into a root only (shallow star topology, no
  // chained/recursive merges), so "merge a third account into an already-
  // merged pair" just means merging into that pair's existing root.
  app.post("/:id/merge", { preHandler: requireRole("admin") }, async (request, reply) => {
    const { id } = request.params as { id: string };
    const parsed = mergeSchema.safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: "intoAccountId is required" });
    const { intoAccountId } = parsed.data;
    if (intoAccountId === id) return reply.code(400).send({ error: "Cannot merge an account into itself" });

    const [source, target] = await Promise.all([
      prisma.account.findUnique({ where: { id } }),
      prisma.account.findUnique({ where: { id: intoAccountId } }),
    ]);
    if (!source || !target) return reply.code(404).send({ error: "Account not found" });
    if (source.mergedIntoId) return reply.code(400).send({ error: "This account is already merged" });
    if (target.mergedIntoId) {
      return reply.code(400).send({ error: "Target is itself a merged account — merge into its root instead" });
    }
    if (!source.institutionId || source.institutionId !== target.institutionId) {
      return reply.code(400).send({ error: "Accounts can only be merged within the same institution" });
    }

    const account = await prisma.$transaction(async (tx) => {
      const updated = await tx.account.update({
        where: { id },
        data: { mergedIntoId: intoAccountId, isTracked: false },
        include: withMergedInto,
      });
      // Existing auto-tag/auto-link rules referencing the old account should
      // keep firing against the account that's actually still live.
      await tx.categoryRuleCondition.updateMany({ where: { matchAccountId: id }, data: { matchAccountId: intoAccountId } });
      await tx.categoryRule.updateMany({ where: { linkedAccountId: id }, data: { linkedAccountId: intoAccountId } });
      return updated;
    });
    return toAccountDTO(account);
  });

  // Undo a merge. Note: CategoryRule repointing done at merge time is NOT
  // reverted (would require remembering pre-merge values) — this is a safety
  // net for "undo a mistake," not a perfect inverse.
  app.post("/:id/unmerge", { preHandler: requireRole("admin") }, async (request, reply) => {
    const { id } = request.params as { id: string };
    const existing = await prisma.account.findUnique({ where: { id } });
    if (!existing) return reply.code(404).send({ error: "Account not found" });
    if (!existing.mergedIntoId) return reply.code(400).send({ error: "Account is not merged" });

    const account = await prisma.account.update({
      where: { id },
      data: { mergedIntoId: null, isTracked: true },
      include: withMergedInto,
    });
    return toAccountDTO(account);
  });

  // Permanently delete a merged (leaf) account, moving its transactions to
  // the account it was merged into. A SimpleFIN reconnect that fixes a
  // broken connection mints a new account id every time, so merged leaves
  // accumulate forever with no way to actually clear them out — this is that
  // escape valve. Deliberately a separate, later step from merging itself
  // (which stays soft/reversible via unmerge): only ever available on an
  // already-merged account, enforced here, not just hidden in the UI.
  app.post("/:id/drop", { preHandler: requireRole("admin") }, async (request, reply) => {
    const { id } = request.params as { id: string };
    const existing = await prisma.account.findUnique({ where: { id } });
    if (!existing) return reply.code(404).send({ error: "Account not found" });
    if (!existing.mergedIntoId) {
      return reply.code(400).send({ error: "Only an already-merged account can be dropped" });
    }
    const targetId = existing.mergedIntoId;

    await prisma.$transaction(async (tx) => {
      // Auto-tag/auto-link rule conditions are already repointed to the
      // target at merge time (see /:id/merge) — only the transaction ledger
      // and per-account records still point at the soon-to-be-deleted id.
      await tx.transaction.updateMany({ where: { accountId: id }, data: { accountId: targetId } });
      await tx.contribution.updateMany({ where: { accountId: id }, data: { accountId: targetId } });
      await tx.goal.updateMany({ where: { accountId: id }, data: { accountId: targetId } });
      // Everything else attached to this id cascades away on delete:
      // BalanceSnapshot (its balance history isn't meaningful once merged),
      // AccountUser (access grants), and any other transaction's
      // transferAccountId pointing here (SetNull — display just goes blank).
      await tx.account.delete({ where: { id } });
    });

    return reply.code(204).send();
  });

  // Balance-over-time for one account, from captured snapshots (every sync +
  // manual balance edit) — powers the Dashboard composition drill-down.
  // Resolves to the whole merge group (root + any leaves merged into it) for
  // continuous history across a reconnect boundary.
  app.get("/:id/balance-history", { preHandler: requireRole("admin", "adult") }, async (request, reply) => {
    const { id } = request.params as { id: string };
    const account = await prisma.account.findUnique({ where: { id } });
    if (!account) return reply.code(404).send({ error: "Account not found" });

    const rootId = account.mergedIntoId ?? account.id;
    const group = await prisma.account.findMany({
      where: { OR: [{ id: rootId }, { mergedIntoId: rootId }] },
      select: { id: true },
    });

    const snapshots = await prisma.balanceSnapshot.findMany({
      where: { accountId: { in: group.map((a) => a.id) } },
      orderBy: { capturedAt: "asc" },
    });
    const history: AccountBalancePoint[] = snapshots.map((s) => ({
      date: s.capturedAt.toISOString(),
      balance: Number(s.balance),
    }));
    return history;
  });
}
