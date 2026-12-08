import crypto from "crypto";
import { prisma } from "@/lib/prisma";
import { RecordStatus, PayMethod, BundleStatus } from "@prisma/client";
import { checkAndAwardCleanPaymentSpin } from "@/lib/rewards";
import { addToRewardPool } from "@/lib/rewardPool";
import { LATE_PENALTY_SESSION_CODE } from "@/lib/fee-calculator";

/**
 * Verify SePay HMAC-SHA256 signature or Secret Token
 * Standard SePay HMAC spec:
 * - Header X-SePay-Signature: sha256=<hex>
 * - Header X-SePay-Timestamp: <unix_seconds>
 * - Sign String: `${timestamp}.${payload}`
 */
export function verifySepaySignature(
  payload: string,
  signature: string,
  secret: string,
  timestamp?: string
): boolean {
  if (!signature || !secret) return false;

  const cleanSignature = signature
    .replace(/^sha256=/i, "")
    .replace(/^Bearer\s+/i, "")
    .trim();
  const cleanSecret = secret.trim();

  // 1. Direct Secret Token / API Key check
  if (cleanSignature === cleanSecret) {
    return true;
  }

  // 2. HMAC SHA256 validation (with timestamp support)
  try {
    const dataToSign = timestamp ? `${timestamp}.${payload}` : payload;
    const expected = crypto
      .createHmac("sha256", cleanSecret)
      .update(dataToSign)
      .digest("hex");

    const sigBuf = Buffer.from(cleanSignature, "hex");
    const expBuf = Buffer.from(expected, "hex");

    if (sigBuf.length === expBuf.length && crypto.timingSafeEqual(sigBuf, expBuf)) {
      return true;
    }

    // Fallback try without timestamp
    if (timestamp) {
      const fallbackExpected = crypto
        .createHmac("sha256", cleanSecret)
        .update(payload)
        .digest("hex");
      const fallbackExpBuf = Buffer.from(fallbackExpected, "hex");
      if (sigBuf.length === fallbackExpBuf.length && crypto.timingSafeEqual(sigBuf, fallbackExpBuf)) {
        return true;
      }
    }

    return false;
  } catch {
    return false;
  }
}

export interface SepayPayload {
  id: number;
  gateway: string;
  transactionDate: string;
  accountNumber: string;
  subAccount: string | null;
  code: string | null;
  content: string;
  transferType: string;
  description: string;
  transferAmount: number;
  referenceCode: string;
  accumulated: number;
  subAccumulated?: number;
}

export interface ParsedContent {
  memberCode: string | null;
  bundleCode: string | null;    // format mới: bundle
  sessionCode: string | null;   // format cũ: session trực tiếp
}

/**
 * Parse nội dung chuyển khoản linh hoạt:
 * Hỗ trợ các trường hợp ngân hàng tự thêm tiền tố (VD: "140736621638-FCKTX AWU-GX83...")
 */
export function parseSepayContent(content: string): ParsedContent {
  if (!content) return { memberCode: null, bundleCode: null, sessionCode: null };
  const upper = content.toUpperCase().trim();

  // Pattern 1a (Bundle có gạch ngang): "... FCKTX NVA-A1B2C3 ..." hoặc "... FCK NVA-A1B2C3 ..."
  const bundleDashMatch = upper.match(/(?:FCK|FCKTX|FCM|FC)\s+([A-Z0-9]+)-([A-Z0-9]{4,8})(?:\s|[^A-Z0-9]|$)/);
  if (bundleDashMatch) {
    return {
      memberCode: bundleDashMatch[1],
      bundleCode: bundleDashMatch[2],
      sessionCode: null,
    };
  }

  // Pattern 1b (Bundle không gạch ngang): "... FCKTX NVAA1B2C3 ..." hoặc "... FCKTX A1B2C3 ..."
  const bundleDirectMatch = upper.match(/(?:FCK|FCKTX|FCM|FC)\s+([A-Z0-9]{4,16})(?:\s|[^A-Z0-9]|$)/);
  if (bundleDirectMatch) {
    const rawCode = bundleDirectMatch[1];
    if (rawCode.length >= 7) {
      const bundleCode = rawCode.slice(-6);
      const memberCode = rawCode.slice(0, -6);
      return { memberCode, bundleCode, sessionCode: null };
    } else if (rawCode.length === 6) {
      return { memberCode: null, bundleCode: rawCode, sessionCode: null };
    }
  }

  // Pattern 2 (Legacy session): "... FCM NVA TS082026 ..."
  const legacyMatch = upper.match(/FCM\s+([A-Z0-9]+)\s+([A-Z0-9]+)/);
  if (legacyMatch) {
    return {
      memberCode: legacyMatch[1],
      bundleCode: null,
      sessionCode: legacyMatch[2],
    };
  }

  return { memberCode: null, bundleCode: null, sessionCode: null };
}

/**
 * Xử lý giao dịch Sepay webhook:
 * 1. Lưu raw transaction
 * 2. Thử match bundle (mới) hoặc session (legacy)
 * 3. Cập nhật trạng thái thanh toán
 */
export async function processSepayTransaction(
  payload: SepayPayload
): Promise<{
  matched: boolean;
  matchType?: "bundle" | "session";
  memberCode?: string;
  bundleCode?: string;
  sessionCode?: string;
}> {
  const { memberCode, bundleCode, sessionCode } = parseSepayContent(
    payload.content ?? payload.description ?? ""
  );

  // Ép kiểu Date an toàn (tránh Invalid Date gây rớt Prisma)
  let txDate = new Date();
  if (payload.transactionDate) {
    const formatted = payload.transactionDate.includes("T")
      ? payload.transactionDate
      : payload.transactionDate.replace(" ", "T");
    const parsed = new Date(formatted);
    if (!isNaN(parsed.getTime())) {
      txDate = parsed;
    }
  }

  // 1. Lưu raw transaction (upsert để tránh trùng)
  const tx = await prisma.sepayTransaction.upsert({
    where: { sepayId: String(payload.id) },
    update: {},
    create: {
      sepayId: String(payload.id),
      gateway: payload.gateway ?? "UNKNOWN",
      accountNumber: payload.accountNumber ?? "",
      transferAmount: payload.transferAmount ?? 0,
      content: payload.content ?? payload.description ?? "",
      referenceCode: payload.referenceCode ?? "",
      transactionDate: txDate,
      isMatched: false,
      matchedMemberCode: memberCode,
      matchedSessionCode: sessionCode,
      matchedBundleCode: bundleCode,
      rawPayload: payload as any,
    },
  });

  // ── Path A: Match theo Bundle (format mới) ─────────────────────────────────
  if (bundleCode) {
    let bundle = await prisma.paymentBundle.findFirst({
      where: {
        bundleCode: { equals: bundleCode, mode: "insensitive" },
        status: { not: BundleStatus.PAID },
      },
      include: {
        items: {
          include: {
            record: {
              include: { session: { select: { code: true } } },
            },
          },
        },
        member: { select: { code: true, user: { select: { name: true } } } },
      },
    });

    if (!bundle && memberCode) {
      bundle = await prisma.paymentBundle.findFirst({
        where: {
          member: { code: { equals: memberCode, mode: "insensitive" } },
          status: { not: BundleStatus.PAID },
        },
        orderBy: { createdAt: "desc" },
        include: {
          items: {
            include: {
              record: {
                include: { session: { select: { code: true } } },
              },
            },
          },
          member: { select: { code: true, user: { select: { name: true } } } },
        },
      });
    }

    if (!bundle) {
      console.warn(`[SePay] Bundle không tìm thấy: memberCode=${memberCode}, bundleCode=${bundleCode}`);
      return { matched: false, memberCode: memberCode ?? undefined, bundleCode };
    }

    // ── KIỂM TRA SỐ TIỀN CHUYỂN KHOẢN VỚI TỔNG TIỀN BUNDLE ──
    // Nếu chuyển ít hơn tổng tiền bundle (dung sai 1đ làm tròn):
    // Không tự động đánh dấu PAID mà chuyển sang chế độ chờ Admin xác nhận thủ công!
    if (payload.transferAmount < bundle.totalAmount - 1) {
      console.warn(
        `[SePay] ⚠️ Giao dịch chuyển thiếu tiền cho Bundle ${bundle.bundleCode} của ${bundle.member?.code}: ` +
        `Chuyển ${payload.transferAmount}đ / Cần ${bundle.totalAmount}đ. ` +
        `Chuyển sang chế độ xác nhận thủ công.`
      );

      // Lưu liên kết thành viên & mã bundle vào giao dịch để Admin tra cứu và xác nhận thủ công
      await prisma.sepayTransaction.update({
        where: { id: tx.id },
        data: {
          isMatched: false,
          matchedMemberId: bundle.memberId,
          matchedMemberCode: bundle.member?.code ?? memberCode,
          matchedBundleCode: bundle.bundleCode,
        },
      });

      return {
        matched: false,
        memberCode: bundle.member?.code ?? memberCode ?? undefined,
        bundleCode: bundle.bundleCode,
      };
    }

    // Cập nhật tất cả records trong bundle thành PAID và bundle thành PAID (dù đã quá hạn)
    await prisma.$transaction([
      ...bundle.items.map((item) =>
        prisma.paymentRecord.update({
          where: { id: item.record.id },
          data: {
            status: RecordStatus.PAID,
            amountPaid: item.record.amountRequired,
            paidAt: new Date(),
            paymentMethod: PayMethod.BANK_TRANSFER,
          },
        })
      ),
      prisma.paymentBundle.update({
        where: { id: bundle.id },
        data: {
          status: BundleStatus.PAID,
          paidAt: new Date(),
          sepayTxId: tx.sepayId,
        },
      }),
      prisma.memberReward.updateMany({
        where: {
          memberId: bundle.memberId,
          note: `pending_bundle:${bundle.bundleCode}`,
        },
        data: {
          note: `used_in_bundle:${bundle.bundleCode}`,
        },
      }),
      prisma.sepayTransaction.update({
        where: { id: tx.id },
        data: {
          isMatched: true,
          matchedMemberId: bundle.memberId,
          matchedMemberCode: bundle.member?.code ?? memberCode,
          matchedBundleCode: bundle.bundleCode,
        },
      }),
    ]);

    // Thưởng lượt quay may mắn nếu thành viên đã đóng đủ tất cả các trận
    await checkAndAwardCleanPaymentSpin(bundle.memberId);

    // Nếu bundle có chứa khoản phạt nộp chậm (LATE_PENALTY) -> cộng vào Quỹ thưởng
    const penaltyItem = bundle.items.find(
      (item) => item.record.session?.code === LATE_PENALTY_SESSION_CODE
    );
    if (penaltyItem && penaltyItem.record.amountRequired > 0) {
      const mName = bundle.member?.user?.name
        ? `${bundle.member.user.name} (${bundle.member.code})`
        : bundle.member?.code;
      await addToRewardPool(
        penaltyItem.record.amountRequired,
        `Nộp phạt chậm (SePay ${bundle.bundleCode})`,
        mName
      );
    }

    console.log(`[SePay] Khớp thành công Bundle: ${bundle.bundleCode} cho TV ${bundle.member?.code}`);
    return {
      matched: true,
      matchType: "bundle",
      memberCode: bundle.member?.code ?? memberCode ?? undefined,
      bundleCode: bundle.bundleCode,
    };
  }

  // ── Path B: Match theo Session (legacy format) ─────────────────────────────
  if (memberCode && sessionCode) {
    const member = await prisma.member.findUnique({
      where: { code: memberCode },
    });
    if (!member) return { matched: false, memberCode, sessionCode };

    const session = await prisma.paymentSession.findUnique({
      where: { code: sessionCode },
    });
    if (!session) return { matched: false, memberCode, sessionCode };

    const record = await prisma.paymentRecord.findUnique({
      where: { sessionId_memberId: { sessionId: session.id, memberId: member.id } },
    });
    if (!record || record.status === RecordStatus.PAID) {
      return { matched: false, memberCode, sessionCode };
    }

    // ── KIỂM TRA SỐ TIỀN CHUYỂN KHOẢN VỚI SỐ TIỀN PHIÊN ──
    // Nếu chuyển ít hơn số tiền cần nộp (dung sai 1đ làm tròn):
    if (payload.transferAmount < record.amountRequired - 1) {
      console.warn(
        `[SePay] ⚠️ Giao dịch chuyển thiếu tiền cho Session ${sessionCode} của ${memberCode}: ` +
        `Chuyển ${payload.transferAmount}đ / Cần ${record.amountRequired}đ. ` +
        `Chuyển sang chế độ xác nhận thủ công.`
      );

      await prisma.sepayTransaction.update({
        where: { id: tx.id },
        data: {
          isMatched: false,
          matchedMemberId: member.id,
          matchedMemberCode: member.code,
          matchedSessionCode: sessionCode,
        },
      });

      return { matched: false, memberCode, sessionCode };
    }

    await prisma.$transaction([
      prisma.paymentRecord.update({
        where: { id: record.id },
        data: {
          status: RecordStatus.PAID,
          amountPaid: payload.transferAmount,
          paidAt: new Date(),
          paymentMethod: PayMethod.BANK_TRANSFER,
          sepayTxId: tx.sepayId,
        },
      }),
      prisma.sepayTransaction.update({
        where: { id: tx.id },
        data: {
          isMatched: true,
          matchedMemberId: member.id,
          matchedSessionCode: sessionCode,
        },
      }),
    ]);

    // Thưởng lượt quay may mắn nếu thành viên đã đóng đủ tất cả các trận
    await checkAndAwardCleanPaymentSpin(member.id);

    console.log(`[SePay] ✅ Session matched: ${memberCode} / ${sessionCode}`);
    return { matched: true, matchType: "session", memberCode, sessionCode };
  }

  return { matched: false };
}

