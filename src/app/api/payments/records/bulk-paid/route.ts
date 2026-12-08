import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { auth } from "@/lib/auth";
import { Role, RecordStatus, PayMethod } from "@prisma/client";
import { checkAndAwardCleanPaymentSpin } from "@/lib/rewards";
import { addToRewardPool } from "@/lib/rewardPool";
import { LATE_PENALTY_SESSION_CODE } from "@/lib/fee-calculator";

// POST /api/payments/records/bulk-paid — Bulk mark records as paid
export async function POST(req: NextRequest) {
  try {
    const session = await auth();
    if (!session || session.user.role !== Role.ADMIN) {
      return NextResponse.json({ error: "Forbidden" }, { status: 403 });
    }

    const body = await req.json();
    const { recordIds } = body as { recordIds: string[] };

    if (!Array.isArray(recordIds) || recordIds.length === 0) {
      return NextResponse.json({ error: "Chưa chọn khoản thu nào" }, { status: 400 });
    }

    // Clean composite IDs (strip '_self' or '_guest' suffixes)
    const realIds = Array.from(new Set(recordIds.map((id) => id.split("_")[0])));

    const records = await prisma.paymentRecord.findMany({
      where: { id: { in: realIds } },
      include: {
        member: { select: { code: true, user: { select: { name: true } } } },
        session: {
          include: { match: { include: { attendances: true } } }
        }
      }
    });

    if (records.length === 0) {
      return NextResponse.json({ error: "Không tìm thấy dữ liệu khoản đóng" }, { status: 404 });
    }

    await Promise.all(
      records.map((r) => {
        const hasSelf = recordIds.includes(r.id + "_self");
        const hasGuest = recordIds.includes(r.id + "_guest");
        const hasPlain = recordIds.includes(r.id);

        let targetAmountPaid = r.amountRequired;
        let targetStatus: RecordStatus = RecordStatus.PAID;

        // Nếu chỉ tick thu phần Thành viên (_self) mà không tick phần Bạn (_guest) và không tick bản ghi gốc
        if (hasSelf && !hasGuest && !hasPlain) {
          const att = r.session.match?.attendances.find((a) => a.memberId === r.memberId);
          if (att && (att.guestCount > 0 || (att.isDrinks && att.drinksGuestCount > 0))) {
            const totalHeads = 1 + att.guestCount;
            const drinkHeads = att.isDrinks ? 1 + (att.drinksGuestCount || 0) : 0;
            const baseFeePerHead = (att.feeAssigned ?? 0) / (totalHeads || 1);
            const drinksFeePerHead = drinkHeads > 0 ? (att.drinksFeeAssigned ?? 0) / (drinkHeads || 1) : 0;
            const memberSelfFee = Math.round(baseFeePerHead + (att.isDrinks ? drinksFeePerHead : 0));

            targetAmountPaid = Math.min(r.amountRequired, memberSelfFee);
            if (targetAmountPaid < r.amountRequired) {
              targetStatus = RecordStatus.PENDING;
            }
          }
        }

        return prisma.paymentRecord.update({
          where: { id: r.id },
          data: {
            status: targetStatus,
            amountPaid: targetAmountPaid,
            paymentMethod: PayMethod.CASH,
            paidAt: new Date(),
          },
        });
      })
    );

    // Kiểm tra và thưởng 1 lượt quay nếu thành viên đã thanh toán sạch toàn bộ bill
    const uniqueMemberIds = Array.from(new Set(records.map((r) => r.memberId)));
    await Promise.all(uniqueMemberIds.map((mId) => checkAndAwardCleanPaymentSpin(mId)));

    // Cộng vào Quỹ thưởng các khoản phạt nộp chậm được thanh toán
    for (const r of records) {
      if (r.session?.code === LATE_PENALTY_SESSION_CODE && r.amountRequired > 0) {
        const mName = r.member?.user?.name
          ? `${r.member.user.name} (${r.member.code})`
          : r.member?.code || r.memberId;
        await addToRewardPool(r.amountRequired, "Nộp phạt chậm (Đóng hàng loạt)", mName);
      }
    }

    return NextResponse.json({
      success: true,
      count: records.length,
    });
  } catch (error: any) {
    console.error("Bulk mark paid error:", error);
    return NextResponse.json({ error: error.message || "Internal server error" }, { status: 500 });
  }
}
