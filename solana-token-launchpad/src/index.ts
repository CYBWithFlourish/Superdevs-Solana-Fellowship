import express, { NextFunction, Request, Response } from "express";
import jwt from "jsonwebtoken";
import bcrypt from "bcryptjs";
import { PrismaClient, Prisma } from "@prisma/client";
import { Decimal } from "@prisma/client/runtime/library";

const app = express();
app.use(express.json());

const prisma = new PrismaClient();
const JWT_SECRET = process.env.JWT_SECRET || "";

if (!JWT_SECRET) {
  console.warn("JWT_SECRET is not set. Authentication will fail.");
}

type AuthedRequest = Request & { userId?: string };

const asyncHandler = (
  fn: (req: Request, res: Response, next: NextFunction) => Promise<unknown> | unknown
) =>
  (req: Request, res: Response, next: NextFunction) =>
    Promise.resolve(fn(req, res, next)).catch(next);

const authMiddleware = (req: AuthedRequest, res: Response, next: NextFunction) => {
  const header = req.headers.authorization;
  if (!header || !header.startsWith("Bearer ")) {
    return res.status(401).json({ error: "Unauthorized" });
  }

  const token = header.split(" ")[1];
  try {
    const payload = jwt.verify(token, JWT_SECRET) as { userId: string };
    req.userId = payload.userId;
    next();
  } catch (err) {
    return res.status(401).json({ error: "Unauthorized" });
  }
};

const toNumber = (value: Decimal | number | null | undefined) => {
  if (value === null || value === undefined) return value as null | undefined;
  if (typeof value === "number") return value;
  return Number(value.toString());
};

const computeLaunchStatus = (
  launch: { totalSupply: number; startsAt: Date; endsAt: Date },
  totalPurchased: number,
  now: Date
): "SOLD_OUT" | "UPCOMING" | "ENDED" | "ACTIVE" => {
  if (totalPurchased >= launch.totalSupply) return "SOLD_OUT";
  if (now < launch.startsAt) return "UPCOMING";
  if (now > launch.endsAt) return "ENDED";
  return "ACTIVE";
};

const formatLaunch = (
  launch: any,
  totalPurchased: number,
  status: "SOLD_OUT" | "UPCOMING" | "ENDED" | "ACTIVE"
) => {
  return {
    id: launch.id,
    creatorId: launch.creatorId,
    name: launch.name,
    symbol: launch.symbol,
    totalSupply: launch.totalSupply,
    pricePerToken: toNumber(launch.pricePerToken),
    startsAt: launch.startsAt,
    endsAt: launch.endsAt,
    maxPerWallet: launch.maxPerWallet,
    description: launch.description,
    status,
    totalPurchased,
    tiers: (launch.tiers || []).map((t: any) => ({
      id: t.id,
      minAmount: t.minAmount,
      maxAmount: t.maxAmount,
      pricePerToken: toNumber(t.pricePerToken),
      orderIndex: t.orderIndex,
    })),
    vesting: launch.vestingConfig
      ? {
          cliffDays: launch.vestingConfig.cliffDays,
          vestingDays: launch.vestingConfig.vestingDays,
          tgePercent: launch.vestingConfig.tgePercent,
        }
      : null,
  };
};

type LaunchResponse = ReturnType<typeof formatLaunch>;

const computeTieredCost = (launch: any, purchaseAmount: number) => {
  if (!launch.tiers || launch.tiers.length === 0) {
    return new Decimal(launch.pricePerToken).mul(purchaseAmount);
  }

  let remaining = purchaseAmount;
  let totalCost = new Decimal(0);
  const basePrice = new Decimal(launch.pricePerToken);

  for (const tier of launch.tiers) {
    if (remaining <= 0) break;
    const capacity = Math.max(tier.maxAmount - tier.minAmount, 0);
    if (capacity <= 0) continue;
    const useAmount = Math.min(remaining, capacity);
    totalCost = totalCost.add(new Decimal(tier.pricePerToken).mul(useAmount));
    remaining -= useAmount;
  }

  if (remaining > 0) {
    totalCost = totalCost.add(basePrice.mul(remaining));
  }

  return totalCost;
};

const calculateVesting = (
  totalPurchased: number,
  launch: any
) => {
  if (!launch.vestingConfig) {
    return {
      totalPurchased,
      tgeAmount: totalPurchased,
      cliffEndsAt: launch.startsAt,
      vestedAmount: totalPurchased,
      lockedAmount: 0,
      claimableAmount: totalPurchased,
    };
  }

  const { cliffDays, vestingDays, tgePercent } = launch.vestingConfig;
  const tgeAmount = Math.floor((totalPurchased * tgePercent) / 100);
  const cliffEndsAt = new Date(launch.startsAt.getTime() + cliffDays * 24 * 60 * 60 * 1000);
  const now = new Date();

  if (now < launch.startsAt) {
    const lockedAmount = totalPurchased;
    return {
      totalPurchased,
      tgeAmount,
      cliffEndsAt,
      vestedAmount: 0,
      lockedAmount,
      claimableAmount: 0,
    };
  }

  let vestedAmount = tgeAmount;
  const remaining = totalPurchased - tgeAmount;

  if (now >= cliffEndsAt) {
    const vestingEnds = new Date(cliffEndsAt.getTime() + vestingDays * 24 * 60 * 60 * 1000);
    if (vestingDays <= 0) {
      vestedAmount = totalPurchased;
    } else if (now >= vestingEnds) {
      vestedAmount = totalPurchased;
    } else {
      const elapsedMs = now.getTime() - cliffEndsAt.getTime();
      const elapsedDays = elapsedMs / (24 * 60 * 60 * 1000);
      const vestedFromSchedule = Math.floor((remaining * elapsedDays) / vestingDays);
      vestedAmount = Math.min(totalPurchased, tgeAmount + vestedFromSchedule);
    }
  }

  const lockedAmount = Math.max(totalPurchased - vestedAmount, 0);
  const claimableAmount = vestedAmount;

  return {
    totalPurchased,
    tgeAmount,
    cliffEndsAt,
    vestedAmount,
    lockedAmount,
    claimableAmount,
  };
};

// Health Check
app.get(
  "/api/health",
  asyncHandler(async (_req, res) => {
    res.status(200).json({ status: "ok" });
  })
);

// Register
app.post(
  "/api/auth/register",
  asyncHandler(async (req, res) => {
    const { email, password, name } = req.body;
    if (!email || !password || !name) {
      return res.status(400).json({ error: "Missing fields" });
    }

    const existing = await prisma.user.findUnique({ where: { email } });
    if (existing) {
      return res.status(409).json({ error: "Email already registered" });
    }

    const hashed = await bcrypt.hash(password, 10);
    const user = await prisma.user.create({ data: { email, password: hashed, name } });
    const token = jwt.sign({ userId: user.id }, JWT_SECRET, { expiresIn: "7d" });
    res.status(201).json({ token, user: { id: user.id, email: user.email, name: user.name } });
  })
);

// Login
app.post(
  "/api/auth/login",
  asyncHandler(async (req, res) => {
    const { email, password } = req.body;
    if (!email || !password) {
      return res.status(400).json({ error: "Missing fields" });
    }

    const user = await prisma.user.findUnique({ where: { email } });
    if (!user) return res.status(401).json({ error: "Invalid credentials" });

    const match = await bcrypt.compare(password, user.password);
    if (!match) return res.status(401).json({ error: "Invalid credentials" });

    const token = jwt.sign({ userId: user.id }, JWT_SECRET, { expiresIn: "7d" });
    res.status(200).json({ token, user: { id: user.id, email: user.email, name: user.name } });
  })
);

// Create launch
app.post(
  "/api/launches",
  authMiddleware,
  asyncHandler(async (req: AuthedRequest, res) => {
    const {
      name,
      symbol,
      totalSupply,
      pricePerToken,
      startsAt,
      endsAt,
      maxPerWallet,
      description,
      tiers,
      vesting,
    } = req.body;

    if (!name || !symbol || totalSupply === undefined || !pricePerToken || !startsAt || !endsAt || maxPerWallet === undefined) {
      return res.status(400).json({ error: "Missing fields" });
    }

    const starts = new Date(startsAt);
    const ends = new Date(endsAt);
    if (isNaN(starts.getTime()) || isNaN(ends.getTime()) || starts >= ends) {
      return res.status(400).json({ error: "Invalid dates" });
    }

    const tierData = Array.isArray(tiers)
      ? tiers.map((t: any, idx: number) => ({
          minAmount: Number(t.minAmount),
          maxAmount: Number(t.maxAmount),
          pricePerToken: new Decimal(t.pricePerToken),
          orderIndex: idx,
        }))
      : [];

    const vestingData = vesting
      ? {
          cliffDays: Number(vesting.cliffDays),
          vestingDays: Number(vesting.vestingDays),
          tgePercent: Number(vesting.tgePercent),
        }
      : undefined;

    const launch = await prisma.launch.create({
      data: {
        name,
        symbol,
        totalSupply: Number(totalSupply),
        pricePerToken: new Decimal(pricePerToken),
        startsAt: starts,
        endsAt: ends,
        maxPerWallet: Number(maxPerWallet),
        description: description || null,
        creatorId: req.userId!,
        tiers: tierData.length ? { create: tierData } : undefined,
        vestingConfig: vestingData ? { create: vestingData } : undefined,
      },
      include: { tiers: { orderBy: { orderIndex: "asc" } }, vestingConfig: true },
    });

    const status = computeLaunchStatus(launch, 0, new Date());
    res.status(201).json(formatLaunch(launch, 0, status));
  })
);

// List launches
app.get(
  "/api/launches",
  asyncHandler(async (req, res) => {
    const page = Number(req.query.page) > 0 ? Number(req.query.page) : 1;
    const limit = Number(req.query.limit) > 0 ? Number(req.query.limit) : 10;
    const statusFilter = req.query.status as string | undefined;
    const now = new Date();

    const launches = await prisma.launch.findMany({
      orderBy: { startsAt: "asc" },
      include: { tiers: { orderBy: { orderIndex: "asc" } }, vestingConfig: true },
    });

    const purchaseSums = await prisma.purchase.groupBy({
      by: ["launchId"],
      _sum: { amount: true },
    });

    const totalsMap = new Map<string, number>();
    purchaseSums.forEach((p: typeof purchaseSums[number]) => totalsMap.set(p.launchId, p._sum.amount || 0));

    const formatted: LaunchResponse[] = launches
      .map((launch: typeof launches[number]) => {
        const totalPurchased = totalsMap.get(launch.id) || 0;
        const status = computeLaunchStatus(launch, totalPurchased, now);
        return formatLaunch(launch, totalPurchased, status);
      })
      .filter((l) => (statusFilter ? l.status === statusFilter : true));

    const total = formatted.length;
    const start = (page - 1) * limit;
    const launchesPage = formatted.slice(start, start + limit);

    res.status(200).json({ launches: launchesPage, total, page, limit });
  })
);

// Get launch by id
app.get(
  "/api/launches/:id",
  asyncHandler(async (req, res) => {
    const id = req.params.id;
    const launch = await prisma.launch.findUnique({
      where: { id },
      include: { tiers: { orderBy: { orderIndex: "asc" } }, vestingConfig: true },
    });

    if (!launch) return res.status(404).json({ error: "Launch not found" });

    const totalPurchased =
      (await prisma.purchase.aggregate({ where: { launchId: id }, _sum: { amount: true } }))._sum
        .amount || 0;
    const status = computeLaunchStatus(launch, totalPurchased, new Date());
    res.status(200).json(formatLaunch(launch, totalPurchased, status));
  })
);

// Update launch
app.put(
  "/api/launches/:id",
  authMiddleware,
  asyncHandler(async (req: AuthedRequest, res) => {
    const id = req.params.id;
    const launch = await prisma.launch.findUnique({
      where: { id },
      include: { tiers: true, vestingConfig: true },
    });

    if (!launch) return res.status(404).json({ error: "Launch not found" });
    if (launch.creatorId !== req.userId) return res.status(403).json({ error: "Forbidden" });

    const {
      name,
      symbol,
      totalSupply,
      pricePerToken,
      startsAt,
      endsAt,
      maxPerWallet,
      description,
      tiers,
      vesting,
    } = req.body;

    const data: any = {};
    if (name !== undefined) data.name = name;
    if (symbol !== undefined) data.symbol = symbol;
    if (totalSupply !== undefined) data.totalSupply = Number(totalSupply);
    if (pricePerToken !== undefined) data.pricePerToken = new Decimal(pricePerToken);
    if (startsAt !== undefined) {
      const starts = new Date(startsAt);
      if (isNaN(starts.getTime())) return res.status(400).json({ error: "Invalid startsAt" });
      data.startsAt = starts;
    }
    if (endsAt !== undefined) {
      const ends = new Date(endsAt);
      if (isNaN(ends.getTime())) return res.status(400).json({ error: "Invalid endsAt" });
      data.endsAt = ends;
    }
    if (maxPerWallet !== undefined) data.maxPerWallet = Number(maxPerWallet);
    if (description !== undefined) data.description = description;

    await prisma.$transaction(async (tx: Prisma.TransactionClient) => {
      await tx.launch.update({ where: { id }, data });

      if (Array.isArray(tiers)) {
        await tx.tier.deleteMany({ where: { launchId: id } });
        if (tiers.length) {
          await tx.tier.createMany({
            data: tiers.map((t: any, idx: number) => ({
              launchId: id,
              minAmount: Number(t.minAmount),
              maxAmount: Number(t.maxAmount),
              pricePerToken: new Decimal(t.pricePerToken),
              orderIndex: idx,
            })),
          });
        }
      }

      if (vesting !== undefined) {
        if (vesting === null) {
          await tx.vestingConfig.deleteMany({ where: { launchId: id } });
        } else {
          await tx.vestingConfig.upsert({
            where: { launchId: id },
            update: {
              cliffDays: Number(vesting.cliffDays),
              vestingDays: Number(vesting.vestingDays),
              tgePercent: Number(vesting.tgePercent),
            },
            create: {
              launchId: id,
              cliffDays: Number(vesting.cliffDays),
              vestingDays: Number(vesting.vestingDays),
              tgePercent: Number(vesting.tgePercent),
            },
          });
        }
      }
    });

    const updated = await prisma.launch.findUnique({
      where: { id },
      include: { tiers: { orderBy: { orderIndex: "asc" } }, vestingConfig: true },
    });

    const totalPurchased =
      (await prisma.purchase.aggregate({ where: { launchId: id }, _sum: { amount: true } }))._sum
        .amount || 0;
    const status = computeLaunchStatus(updated!, totalPurchased, new Date());
    res.status(200).json(formatLaunch(updated, totalPurchased, status));
  })
);

// Add whitelist addresses
app.post(
  "/api/launches/:id/whitelist",
  authMiddleware,
  asyncHandler(async (req: AuthedRequest, res) => {
    const id = req.params.id;
    const { addresses } = req.body;
    if (!Array.isArray(addresses) || addresses.length === 0) {
      return res.status(400).json({ error: "Addresses required" });
    }

    const launch = await prisma.launch.findUnique({ where: { id } });
    if (!launch) return res.status(404).json({ error: "Launch not found" });
    if (launch.creatorId !== req.userId) return res.status(403).json({ error: "Forbidden" });

    const result = await prisma.whitelistEntry.createMany({
      data: addresses.map((address: string) => ({ launchId: id, address })),
      skipDuplicates: true,
    });

    const total = await prisma.whitelistEntry.count({ where: { launchId: id } });
    res.status(200).json({ added: result.count, total });
  })
);

// Get whitelist
app.get(
  "/api/launches/:id/whitelist",
  authMiddleware,
  asyncHandler(async (req: AuthedRequest, res) => {
    const id = req.params.id;
    const launch = await prisma.launch.findUnique({ where: { id } });
    if (!launch) return res.status(404).json({ error: "Launch not found" });
    if (launch.creatorId !== req.userId) return res.status(403).json({ error: "Forbidden" });

    const addresses = await prisma.whitelistEntry.findMany({ where: { launchId: id } });
    res.status(200).json({ addresses: addresses.map((a: typeof addresses[number]) => a.address), total: addresses.length });
  })
);

// Delete whitelist address
app.delete(
  "/api/launches/:id/whitelist/:address",
  authMiddleware,
  asyncHandler(async (req: AuthedRequest, res) => {
    const id = req.params.id;
    const address = req.params.address;

    const launch = await prisma.launch.findUnique({ where: { id } });
    if (!launch) return res.status(404).json({ error: "Launch not found" });
    if (launch.creatorId !== req.userId) return res.status(403).json({ error: "Forbidden" });

    const deleted = await prisma.whitelistEntry.deleteMany({ where: { launchId: id, address } });
    if (deleted.count === 0) return res.status(404).json({ error: "Address not found" });
    res.status(200).json({ removed: true });
  })
);

// Create referral code
app.post(
  "/api/launches/:id/referrals",
  authMiddleware,
  asyncHandler(async (req: AuthedRequest, res) => {
    const id = req.params.id;
    const { code, discountPercent, maxUses } = req.body;
    if (!code || discountPercent === undefined || maxUses === undefined) {
      return res.status(400).json({ error: "Missing fields" });
    }

    const launch = await prisma.launch.findUnique({ where: { id } });
    if (!launch) return res.status(404).json({ error: "Launch not found" });
    if (launch.creatorId !== req.userId) return res.status(403).json({ error: "Forbidden" });

    const existing = await prisma.referralCode.findUnique({
      where: { launchId_code: { launchId: id, code } },
    });
    if (existing) return res.status(409).json({ error: "Code already exists" });

    const referral = await prisma.referralCode.create({
      data: {
        launchId: id,
        code,
        discountPercent: Number(discountPercent),
        maxUses: Number(maxUses),
      },
    });

    res.status(201).json({ ...referral, usedCount: referral.usedCount });
  })
);

// List referral codes
app.get(
  "/api/launches/:id/referrals",
  authMiddleware,
  asyncHandler(async (req: AuthedRequest, res) => {
    const id = req.params.id;
    const launch = await prisma.launch.findUnique({ where: { id } });
    if (!launch) return res.status(404).json({ error: "Launch not found" });
    if (launch.creatorId !== req.userId) return res.status(403).json({ error: "Forbidden" });

    const codes = await prisma.referralCode.findMany({ where: { launchId: id } });
    res.status(200).json(codes);
  })
);

// Purchase tokens
app.post(
  "/api/launches/:id/purchase",
  authMiddleware,
  asyncHandler(async (req: AuthedRequest, res) => {
    const id = req.params.id;
    const { walletAddress, amount, txSignature, referralCode } = req.body;

    if (!walletAddress || amount === undefined || !txSignature) {
      return res.status(400).json({ error: "Missing fields" });
    }

    const purchaseAmount = Number(amount);
    if (purchaseAmount <= 0) return res.status(400).json({ error: "Invalid amount" });

    try {
      const result = await prisma.$transaction(async (tx: Prisma.TransactionClient) => {
        const launch = await tx.launch.findUnique({
          where: { id },
          include: {
            tiers: { orderBy: { orderIndex: "asc" } },
            whitelist: true,
          },
        });

        if (!launch) throw new Error("NOT_FOUND");

        const totalPurchased =
          (await tx.purchase.aggregate({ where: { launchId: id }, _sum: { amount: true } }))._sum
            .amount || 0;

        const status = computeLaunchStatus(launch, totalPurchased, new Date());
        if (status !== "ACTIVE") throw new Error("NOT_ACTIVE");

        if (launch.whitelist.length > 0 && !launch.whitelist.some((w: { address: string }) => w.address === walletAddress)) {
          throw new Error("NOT_WHITELISTED");
        }

        const userPurchased =
          (await tx.purchase.aggregate({ where: { launchId: id, userId: req.userId }, _sum: { amount: true } }))._sum
            .amount || 0;
        if (userPurchased + purchaseAmount > launch.maxPerWallet) {
          throw new Error("MAX_PER_WALLET");
        }

        if (totalPurchased + purchaseAmount > launch.totalSupply) {
          throw new Error("TOTAL_SUPPLY");
        }

        const existingTx = await tx.purchase.findUnique({ where: { txSignature } });
        if (existingTx) throw new Error("DUP_TX");

        let referral = null as any;
        if (referralCode) {
          referral = await tx.referralCode.findUnique({
            where: { launchId_code: { launchId: id, code: referralCode } },
          });
          if (!referral || referral.usedCount >= referral.maxUses) {
            throw new Error("INVALID_REFERRAL");
          }
        }

        const totalCost = computeTieredCost(launch, purchaseAmount);
        const discountedCost = referral
          ? totalCost.mul(new Decimal(100 - referral.discountPercent)).div(new Decimal(100))
          : totalCost;

        const purchase = await tx.purchase.create({
          data: {
            launchId: id,
            userId: req.userId!,
            walletAddress,
            amount: purchaseAmount,
            totalCost: discountedCost,
            txSignature,
            referralId: referral ? referral.id : null,
          },
        });

        if (referral) {
          await tx.referralCode.update({ where: { id: referral.id }, data: { usedCount: { increment: 1 } } });
        }

        return { purchase, totalCost: discountedCost };
      });

      res.status(201).json({
        ...result.purchase,
        totalCost: toNumber(result.totalCost),
      });
    } catch (err: any) {
      const code = err?.message;
      if (code === "NOT_FOUND") return res.status(404).json({ error: "Launch not found" });
      if (code === "NOT_ACTIVE") return res.status(400).json({ error: "Launch not active" });
      if (code === "NOT_WHITELISTED") return res.status(400).json({ error: "Wallet not whitelisted" });
      if (code === "MAX_PER_WALLET") return res.status(400).json({ error: "Exceeds max per wallet" });
      if (code === "TOTAL_SUPPLY") return res.status(400).json({ error: "Exceeds total supply" });
      if (code === "DUP_TX") return res.status(400).json({ error: "Duplicate transaction" });
      if (code === "INVALID_REFERRAL") return res.status(400).json({ error: "Invalid referral" });
      console.error(err);
      return res.status(500).json({ error: "Internal server error" });
    }
  })
);

// Get purchases
app.get(
  "/api/launches/:id/purchases",
  authMiddleware,
  asyncHandler(async (req: AuthedRequest, res) => {
    const id = req.params.id;
    const launch = await prisma.launch.findUnique({ where: { id } });
    if (!launch) return res.status(404).json({ error: "Launch not found" });

    const isCreator = launch.creatorId === req.userId;
    const where = isCreator ? { launchId: id } : { launchId: id, userId: req.userId };

    const purchases = await prisma.purchase.findMany({ where });
    res.status(200).json({
      purchases: purchases.map((p: typeof purchases[number]) => ({
        ...p,
        totalCost: toNumber(p.totalCost),
      })),
      total: purchases.length,
    });
  })
);

// Vesting schedule
app.get(
  "/api/launches/:id/vesting",
  asyncHandler(async (req, res) => {
    const id = req.params.id;
    const walletAddress = req.query.walletAddress as string | undefined;
    if (!walletAddress) return res.status(400).json({ error: "walletAddress required" });

    const launch = await prisma.launch.findUnique({
      where: { id },
      include: { vestingConfig: true },
    });
    if (!launch) return res.status(404).json({ error: "Launch not found" });

    const totalPurchased =
      (await prisma.purchase.aggregate({ where: { launchId: id, walletAddress }, _sum: { amount: true } }))._sum
        .amount || 0;

    const vesting = calculateVesting(totalPurchased, launch);
    res.status(200).json(vesting);
  })
);

// Global error handler
app.use((err: any, _req: Request, res: Response, _next: NextFunction) => {
  console.error(err);
  res.status(500).json({ error: "Internal server error" });
});

app.listen(3000, () => {
  console.log("Server running on port 3000");
});
