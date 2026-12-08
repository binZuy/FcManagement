import { prisma } from "@/lib/prisma";

const REWARD_POOL_KEY = "REWARD_POOL";
const REWARD_POOL_HISTORY_KEY = "REWARD_POOL_HISTORY";
const MAX_HISTORY_ITEMS = 100;

export interface RewardPoolHistoryItem {
  id: string;
  type: "ADD" | "DEDUCT";
  amount: number;
  balanceAfter: number;
  memberName?: string;
  reason: string;
  createdAt: string;
}

/**
 * Lấy số dư hiện tại của Quỹ thưởng (khởi tạo 0 nếu chưa có)
 */
export async function getRewardPoolBalance(): Promise<number> {
  try {
    const setting = await prisma.systemSetting.findUnique({
      where: { key: REWARD_POOL_KEY },
    });
    if (!setting) return 0;
    const val = Number((setting.value as any)?.balance ?? setting.value);
    return isNaN(val) ? 0 : Math.max(0, val);
  } catch (error) {
    console.error("Lỗi getRewardPoolBalance:", error);
    return 0;
  }
}

/**
 * Lấy lịch sử biến động Quỹ thưởng (mới nhất lên đầu)
 */
export async function getRewardPoolHistory(): Promise<RewardPoolHistoryItem[]> {
  try {
    const setting = await prisma.systemSetting.findUnique({
      where: { key: REWARD_POOL_HISTORY_KEY },
    });
    if (!setting || !Array.isArray(setting.value)) return [];
    return setting.value as unknown as RewardPoolHistoryItem[];
  } catch (error) {
    console.error("Lỗi getRewardPoolHistory:", error);
    return [];
  }
}

async function appendRewardPoolHistory(entry: RewardPoolHistoryItem): Promise<void> {
  try {
    const currentHistory = await getRewardPoolHistory();
    const nextHistory = [entry, ...currentHistory].slice(0, MAX_HISTORY_ITEMS);
    await prisma.systemSetting.upsert({
      where: { key: REWARD_POOL_HISTORY_KEY },
      update: { value: nextHistory as any },
      create: { key: REWARD_POOL_HISTORY_KEY, value: nextHistory as any },
    });
  } catch (error) {
    console.error("Lỗi appendRewardPoolHistory:", error);
  }
}

/**
 * Cộng thêm tiền vào Quỹ thưởng (ví dụ: khi có người nộp phạt LATE_PENALTY)
 */
export async function addToRewardPool(
  amount: number,
  reason?: string,
  memberName?: string
): Promise<number> {
  if (amount <= 0) return await getRewardPoolBalance();
  try {
    const current = await getRewardPoolBalance();
    const newBalance = current + amount;
    const now = new Date().toISOString();
    await prisma.systemSetting.upsert({
      where: { key: REWARD_POOL_KEY },
      update: {
        value: { balance: newBalance, lastUpdatedReason: reason || "add", updatedAt: now },
      },
      create: {
        key: REWARD_POOL_KEY,
        value: { balance: newBalance, lastUpdatedReason: reason || "add", updatedAt: now },
      },
    });
    await appendRewardPoolHistory({
      id: `${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
      type: "ADD",
      amount,
      balanceAfter: newBalance,
      memberName: memberName || undefined,
      reason: reason || "Nộp phạt chậm",
      createdAt: now,
    });
    return newBalance;
  } catch (error) {
    console.error("Lỗi addToRewardPool:", error);
    return 0;
  }
}

/**
 * Trừ bớt tiền trong Quỹ thưởng (ví dụ: khi thành viên trúng Voucher discount)
 */
export async function deductFromRewardPool(
  amount: number,
  reason?: string,
  memberName?: string
): Promise<number> {
  if (amount <= 0) return await getRewardPoolBalance();
  try {
    const current = await getRewardPoolBalance();
    const newBalance = Math.max(0, current - amount);
    const now = new Date().toISOString();
    await prisma.systemSetting.upsert({
      where: { key: REWARD_POOL_KEY },
      update: {
        value: { balance: newBalance, lastUpdatedReason: reason || "deduct", updatedAt: now },
      },
      create: {
        key: REWARD_POOL_KEY,
        value: { balance: newBalance, lastUpdatedReason: reason || "deduct", updatedAt: now },
      },
    });
    await appendRewardPoolHistory({
      id: `${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
      type: "DEDUCT",
      amount,
      balanceAfter: newBalance,
      memberName: memberName || undefined,
      reason: reason || "Trúng voucher giảm tiền sân",
      createdAt: now,
    });
    return newBalance;
  } catch (error) {
    console.error("Lỗi deductFromRewardPool:", error);
    return 0;
  }
}
