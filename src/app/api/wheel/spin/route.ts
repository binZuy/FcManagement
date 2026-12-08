import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { auth } from "@/lib/auth";
import { RecordStatus } from "@prisma/client";
import { deductFromRewardPool, getRewardPoolBalance, getRewardPoolHistory } from "@/lib/rewardPool";

export const dynamic = "force-dynamic";

// GET /api/wheel/spin — Lấy lịch sử quay gần đây công khai của toàn bộ FC
export async function GET() {
  try {
    const history = await prisma.memberReward.findMany({
      take: 30,
      orderBy: { createdAt: "desc" },
      include: {
        member: {
          include: {
            user: { select: { name: true, image: true } },
          },
        },
      },
    });

    const formatted = history.map((h) => ({
      id: h.id,
      name: h.member.user.name || h.member.code,
      image: h.member.user.image,
      prize: `${h.icon} ${h.label}`,
      prizeId: h.prizeId,
      discountAmount: h.discountAmount,
      isFreeMatch: h.isFreeMatch,
      isUsed: h.isUsed,
      createdAt: h.createdAt,
    }));

    const [poolBalance, poolHistory] = await Promise.all([
      getRewardPoolBalance(),
      getRewardPoolHistory(),
    ]);
    return NextResponse.json({ success: true, history: formatted, poolBalance, poolHistory });
  } catch (error: any) {
    console.error("Lỗi lấy lịch sử quay:", error);
    return NextResponse.json({ error: error.message || "Lỗi server" }, { status: 500 });
  }
}

// POST /api/wheel/spin — Thực hiện trừ lượt quay và lưu phần thưởng (Hỗ trợ cả Thành viên đã đăng nhập & Khách)
export async function POST(req: NextRequest) {
  try {
    const session = await auth();
    const body = await req.json();
    const { memberId, prizeId, label, icon } = body;

    if (!memberId || !prizeId || !label) {
      return NextResponse.json({ error: "Thiếu thông tin người quay hoặc phần thưởng" }, { status: 400 });
    }

    // Nếu đã đăng nhập và không phải Admin, chỉ được quay lượt của chính mình
    if (session?.user?.id) {
      const isAdmin = session.user.role === "ADMIN";
      if (!isAdmin) {
        const loggedMember = await prisma.member.findUnique({
          where: { userId: session.user.id },
          select: { id: true },
        });
        if (!loggedMember || loggedMember.id !== memberId) {
          return NextResponse.json(
            { error: "Bạn chỉ có thể thực hiện quay lượt của chính mình!" },
            { status: 403 }
          );
        }
      }
    }

    const member = await prisma.member.findUnique({
      where: { id: memberId },
      include: {
        user: { select: { name: true } },
        paymentRecords: {
          select: {
            status: true,
            amountRequired: true,
            amountPaid: true,
          },
        },
      },
    });

    if (!member) {
      return NextResponse.json({ error: "Không tìm thấy thành viên" }, { status: 404 });
    }

    // 1. Kiểm tra thành viên có trận nào chưa đóng tiền không
    const unpaidCount = member.paymentRecords.filter(
      (r) => r.status !== RecordStatus.WAIVED && (r.amountRequired - r.amountPaid) > 0
    ).length;

    if (unpaidCount > 0) {
      return NextResponse.json(
        { error: `Còn ${unpaidCount} trận chưa đóng tiền nè! Đóng xong là được quẩy nha 💸` },
        { status: 400 }
      );
    }

    // 2. Kiểm tra số lượt quay còn lại
    if (member.spinsAvailable <= 0) {
      return NextResponse.json(
        { error: "Hết lượt rùi! Trận sau đá tốt + nộp đủ là có lượt ngay nha 🔥" },
        { status: 400 }
      );
    }

    // 3. Tra cứu cấu hình phần thưởng thực tế từ DB
    const wheelSetting = await prisma.systemSetting.findUnique({
      where: { key: "WHEEL_OPTIONS" },
    });
    const options = Array.isArray(wheelSetting?.value) ? (wheelSetting.value as any[]) : [];
    const matchedOpt = options.find((o) => o.id === prizeId);

    const discountAmount = matchedOpt?.discountAmount ?? (
      matchedOpt?.rewardType === "DISCOUNT_20K" ? 20000 :
      matchedOpt?.rewardType === "DISCOUNT_10K" ? 10000 :
      matchedOpt?.rewardType === "DISCOUNT_5K" ? 5000 :
      matchedOpt?.rewardType === "DISCOUNT_2K" ? 2000 :
      prizeId === "6" ? 10000 :
      prizeId === "5" ? 20000 :
      prizeId === "4" ? 5000 : 0
    );
    const isFreeMatch = matchedOpt?.isFreeMatch ?? (matchedOpt?.rewardType === "FREE_MATCH" || prizeId === "8");
    const isFreeDrink = matchedOpt?.isFreeDrink ?? (matchedOpt?.rewardType === "FREE_DRINK" || prizeId === "7");
    const isMotm = matchedOpt?.rewardType === "MOTM_NEXT_MATCH" || label.toLowerCase().includes("motm");
    const isNoneReward = matchedOpt?.rewardType === "NONE" || (discountAmount === 0 && !isFreeMatch && !isFreeDrink && !isMotm);

    const [updatedMember, newReward] = await prisma.$transaction([
      prisma.member.update({
        where: { id: memberId },
        data: {
          spinsAvailable: { decrement: 1 },
        },
      }),
      prisma.memberReward.create({
        data: {
          memberId,
          prizeId,
          label,
          icon: icon || "🎁",
          discountAmount,
          isFreeMatch,
          isFreeDrink,
          isUsed: isNoneReward,
          ...(isNoneReward ? { note: "none_reward" } : {}),
        },
      }),
    ]);

    // Trừ quỹ thưởng nếu trúng voucher discount tiền
    let poolBalance: number | undefined;
    if (discountAmount > 0) {
      const displayName = member.user?.name ? `${member.user.name} (${member.code})` : member.code;
      poolBalance = await deductFromRewardPool(discountAmount, `Trúng ${label}`, displayName);
    }

    return NextResponse.json({
      success: true,
      spinsRemaining: updatedMember.spinsAvailable,
      reward: newReward,
      ...(poolBalance !== undefined ? { poolBalance } : {}),
    });
  } catch (error: any) {
    console.error("Lỗi khi xử lý vòng quay:", error);
    return NextResponse.json({ error: error.message || "Lỗi server" }, { status: 500 });
  }
}
