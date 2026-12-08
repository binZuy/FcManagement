import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { auth } from "@/lib/auth";
import {
  AttendStatus,
  MatchResult,
  MatchStatus,
  MatchType,
  Role,
  TeamSide,
  RecordStatus,
  PaymentType,
  PaymentStatus,
} from "@prisma/client";
import { calcFeePerHeadInternal } from "@/lib/fee-calculator";

type Params = { params: Promise<{ id: string }> };

// GET /api/matches/:id
export async function GET(_req: NextRequest, { params }: Params) {
  const { id } = await params;

  const match = await prisma.matchSession.findUnique({
    where: { id },
    include: {
      attendances: {
        include: {
          member: { include: { user: { select: { name: true, image: true } } } },
        },
        orderBy: { member: { user: { name: "asc" } } },
      },
      motmMember: {
        include: { user: { select: { name: true, image: true } } },
      },
      comments: {
        include: { user: { select: { name: true, image: true } } },
        orderBy: { createdAt: "desc" },
      },
      paymentSessions: {
        include: { _count: { select: { paymentRecords: true } } },
      },
    },
  });

  if (!match) {
    return NextResponse.json({ error: "Trận đấu không tồn tại" }, { status: 404 });
  }

  return NextResponse.json({ data: match });
}

// Helper: tính fee per head cho 1 attendance, tích hợp cả INTERNAL lẫn EXTERNAL
function resolveFeePH(params: {
  matchType: string;
  result: string | null;
  feeSplitMethod: string;
  feeTotal: number | null;
  feeDefault: number | null;
  feeWinner: number | null;
  feeLose: number | null;
  feeDraw: number | null;
  teamSide: string | null;
  totalHeads: number;
  winningHeads: number;
  losingHeads: number;
}): number {
  const { matchType, result, feeSplitMethod, feeTotal, feeDefault, feeWinner, feeLose, feeDraw,
          teamSide, totalHeads, winningHeads, losingHeads } = params;
  if (!result) return 0;

  if (feeTotal && feeTotal > 0) {
    if (matchType === "INTERNAL") {
      // Dùng calcFeePerHeadInternal từ fee-calculator (kèo lấy từ constants.ts)
      return calcFeePerHeadInternal({
        feeSplitMethod: feeSplitMethod || "EQUAL",
        feeTotal,
        result,
        teamSide,
        totalHeads,
        winningHeads,
        losingHeads,
      });
    } else {
      // FRIENDLY – chia đều
      return totalHeads > 0 ? feeTotal / totalHeads : 0;
    }
  }

  // Dùng feeDefault / feeWinner / feeLose / feeDraw
  if (feeDefault || feeWinner || feeLose || feeDraw) {
    if (matchType === "FRIENDLY" || matchType === "EXTERNAL") {
      if (result === "WIN") return feeWinner ?? feeDefault ?? 0;
      if (result === "LOSE") return feeLose ?? feeDefault ?? 0;
      if (result === "DRAW") return feeDraw ?? feeDefault ?? 0;
    }
    return feeDefault ?? 0;
  }

  return 0;
}

// Handler cập nhật match + tính feeAssigned cho từng attendance
async function handleUpdateMatch(request: NextRequest, { params }: Params) {
  const session = await auth();
  if (!session?.user) return NextResponse.json({ error: "Chưa đăng nhập" }, { status: 401 });
  if (session.user.role !== Role.ADMIN) return NextResponse.json({ error: "Không có quyền" }, { status: 403 });

  const { id } = await params;
  const body = await request.json();
  const {
    result,
    status,
    title,
    location,
    note,
    matchDate,
    matchType,
    opponentName,
    feeWinner,
    feeLose,
    feeDraw,
    feeDefault,
    feeTotal,
    drinksFeeTotal,
    feeSplitMethod,
    motmMemberId,
    motmNote,
    photos,
  } = body;

  const match = await prisma.matchSession.findUnique({
    where: { id },
    include: { attendances: true },
  });
  if (!match) return NextResponse.json({ error: "Không tìm thấy trận đấu" }, { status: 404 });

  let finalStatus: MatchStatus = match.status;
  if (status) finalStatus = status as MatchStatus;

  const updateData: any = {
    title: title !== undefined ? title : undefined,
    location: location !== undefined ? location : undefined,
    note: note !== undefined ? note : undefined,
    status: finalStatus,
    result: (result === "" ? null : result) as MatchResult | null | undefined,
    feeTotal: feeTotal != null ? parseFloat(feeTotal) : undefined,
    feeWinner: feeWinner != null ? parseFloat(feeWinner) : undefined,
    feeLose: feeLose != null ? parseFloat(feeLose) : undefined,
    feeDraw: feeDraw != null ? parseFloat(feeDraw) : undefined,
    feeDefault: feeDefault != null ? parseFloat(feeDefault) : undefined,
    drinksFeeTotal: drinksFeeTotal != null ? parseFloat(drinksFeeTotal) : undefined,
    feeSplitMethod: feeSplitMethod ?? undefined,
    motmMemberId: motmMemberId !== undefined ? (motmMemberId ? motmMemberId : null) : undefined,
    motmNote: motmNote !== undefined ? motmNote : undefined,
    photos: photos !== undefined && Array.isArray(photos) ? photos : undefined,
  };

  if (matchDate) {
    updateData.matchDate = new Date(matchDate);
  }
  if (matchType) {
    updateData.matchType = matchType as MatchType;
    if (matchType === "INTERNAL") {
      updateData.opponentName = null;
    } else if (opponentName !== undefined) {
      updateData.opponentName = opponentName;
    }
  } else if (opponentName !== undefined) {
    updateData.opponentName = opponentName;
  }

  const updated = await prisma.matchSession.update({
    where: { id },
    data: updateData,
  });

  const currentType = updated.matchType;
  const currentResult = updated.result;

  const getSide = (a: { teamSide?: TeamSide | null }) => a.teamSide ?? TeamSide.TEAM_A;
  const active = match.attendances.filter(a => a.status === AttendStatus.ATTENDED || a.status === AttendStatus.LATE);
  const toUpdateAttendances = match.attendances.filter(
    a => a.status === AttendStatus.ATTENDED || a.status === AttendStatus.LATE || a.isDrinks
  );
  const totalHeads = active.reduce((s, a) => s + 1 + (a.guestCount || 0), 0);
  const winningTeamSide = currentResult === "WIN" ? TeamSide.TEAM_A : currentResult === "LOSE" ? TeamSide.TEAM_B : null;
  const losingTeamSide = winningTeamSide === TeamSide.TEAM_A ? TeamSide.TEAM_B : winningTeamSide === TeamSide.TEAM_B ? TeamSide.TEAM_A : null;

  const winningHeads = winningTeamSide ? active.filter(a => getSide(a) === winningTeamSide).reduce((s, a) => s + 1 + (a.guestCount || 0), 0) : 0;
  const losingHeads = losingTeamSide ? active.filter(a => getSide(a) === losingTeamSide).reduce((s, a) => s + 1 + (a.guestCount || 0), 0) : 0;

  // Tiền nước tính trên TẤT CẢ người uống (kể cả thành viên không tham gia đá bóng)
  const drinkHeads = match.attendances.reduce((s, a) => s + (a.isDrinks ? 1 + (a.drinksGuestCount || 0) : 0), 0);
  const drinksFeePerHead = drinkHeads > 0 && updated.drinksFeeTotal ? updated.drinksFeeTotal / drinkHeads : 0;

  if (toUpdateAttendances.length > 0) {
    await Promise.all(toUpdateAttendances.map(a => {
      const isPlayer = a.status === AttendStatus.ATTENDED || a.status === AttendStatus.LATE;
      const side = getSide(a);
      let memberResult: MatchResult | null = null;
      if (isPlayer && currentResult) {
        if (side === TeamSide.TEAM_A) memberResult = currentResult as MatchResult;
        else if (side === TeamSide.TEAM_B) {
          if (currentResult === "WIN") memberResult = MatchResult.LOSE;
          else if (currentResult === "LOSE") memberResult = MatchResult.WIN;
          else memberResult = MatchResult.DRAW;
        } else memberResult = currentResult as MatchResult;
      }

      const fpH = isPlayer ? resolveFeePH({
        matchType: currentType,
        result: currentResult,
        feeSplitMethod: updated.feeSplitMethod || "EQUAL",
        feeTotal: updated.feeTotal,
        feeDefault: updated.feeDefault,
        feeWinner: updated.feeWinner,
        feeLose: updated.feeLose,
        feeDraw: updated.feeDraw,
        teamSide: side,
        totalHeads,
        winningHeads,
        losingHeads,
      }) : 0;

      const feeAssigned = isPlayer ? fpH * (1 + (a.guestCount || 0)) : 0;
      const drinksFeeAssigned = (a.isDrinks ? 1 + (a.drinksGuestCount || 0) : 0) * drinksFeePerHead;

      return prisma.matchAttendance.update({
        where: { id: a.id },
        data: { matchResultForMember: memberResult, feeAssigned, drinksFeeAssigned },
      });
    }));
  }

  return NextResponse.json({ data: updated });
}

export async function PUT(request: NextRequest, ctx: Params) {
  return handleUpdateMatch(request, ctx);
}

export async function PATCH(request: NextRequest, ctx: Params) {
  return handleUpdateMatch(request, ctx);
}

export async function DELETE(request: NextRequest, { params }: Params) {
  const session = await auth();
  if (!session?.user) return NextResponse.json({ error: "Chưa đăng nhập" }, { status: 401 });
  if (session.user.role !== Role.ADMIN) return NextResponse.json({ error: "Không có quyền" }, { status: 403 });

  const { id } = await params;

  const match = await prisma.matchSession.findUnique({ where: { id } });
  if (!match) return NextResponse.json({ error: "Trận đấu không tồn tại" }, { status: 404 });

  // Xóa các PaymentSession liên quan trước, sau đó xóa MatchSession
  await prisma.$transaction([
    prisma.paymentSession.deleteMany({ where: { matchId: id } }),
    prisma.matchSession.delete({ where: { id } }),
  ]);

  return NextResponse.json({ success: true, message: "Đã xóa trận đấu thành công" });
}

// POST /api/matches/:id — Tạo / Đồng bộ PaymentSession từ kết quả trận
export async function POST(request: NextRequest, { params }: Params) {
  const session = await auth();
  if (!session?.user) return NextResponse.json({ error: "Chưa đăng nhập" }, { status: 401 });
  if (session.user.role !== Role.ADMIN) return NextResponse.json({ error: "Không có quyền" }, { status: 403 });

  const { id } = await params;

  // Lấy match với tất cả attendance hiện tại (đã được upsert)
  const match = await prisma.matchSession.findUnique({
    where: { id },
    include: {
      attendances: {
        where: {
          OR: [
            { status: { in: [AttendStatus.ATTENDED, AttendStatus.LATE] } },
            { isDrinks: true },
          ],
        },
      },
      paymentSessions: { include: { paymentRecords: true } },
    },
  });

  if (!match) return NextResponse.json({ error: "Không tìm thấy trận đấu" }, { status: 404 });

  await prisma.matchSession.update({ where: { id }, data: { status: MatchStatus.DONE } });

  // Tạo phiên thu tiền nếu chưa có
  let paySession = match.paymentSessions[0];
  if (!paySession) {
    paySession = await prisma.paymentSession.create({
      data: {
        code: match.code,
        title: `Tiền sân: ${match.title}`,
        type: PaymentType.MATCH_FEE,
        matchId: match.id,
        status: PaymentStatus.OPEN,
      },
    }) as any;
    (paySession as any).paymentRecords = [];
  }

  const active = match.attendances;
  if (active.length === 0) {
    return NextResponse.json({ data: paySession, warning: "Chưa có thành viên điểm danh" }, { status: 200 });
  }

  const players = active.filter(a => a.status === AttendStatus.ATTENDED || a.status === AttendStatus.LATE);
  const getSide = (a: { teamSide?: TeamSide | null }) => a.teamSide ?? TeamSide.TEAM_A;
  const totalHeads = players.reduce((s, a) => s + 1 + (a.guestCount || 0), 0);
  const winningTeamSide = match.result === MatchResult.WIN ? TeamSide.TEAM_A : match.result === MatchResult.LOSE ? TeamSide.TEAM_B : null;
  const losingTeamSide = winningTeamSide === TeamSide.TEAM_A ? TeamSide.TEAM_B : winningTeamSide === TeamSide.TEAM_B ? TeamSide.TEAM_A : null;

  const winningHeads = winningTeamSide ? players.filter(a => getSide(a) === winningTeamSide).reduce((s, a) => s + 1 + (a.guestCount || 0), 0) : 0;
  const losingHeads = losingTeamSide ? players.filter(a => getSide(a) === losingTeamSide).reduce((s, a) => s + 1 + (a.guestCount || 0), 0) : 0;

  const drinkHeads = active.reduce((s, a) => s + (a.isDrinks ? 1 + (a.drinksGuestCount || 0) : 0), 0);
  const drinksFeePerHead = drinkHeads > 0 && match.drinksFeeTotal ? match.drinksFeeTotal / drinkHeads : 0;

  const existingRecords: any[] = (paySession as any).paymentRecords ?? [];

  await Promise.all(
    active.map(async (a) => {
      const isPlayer = a.status === AttendStatus.ATTENDED || a.status === AttendStatus.LATE;
      const side = getSide(a);
      const fpH = isPlayer ? resolveFeePH({
        matchType: match.matchType,
        result: match.result,
        feeSplitMethod: match.feeSplitMethod || "EQUAL",
        feeTotal: match.feeTotal,
        feeDefault: match.feeDefault,
        feeWinner: match.feeWinner,
        feeLose: match.feeLose,
        feeDraw: match.feeDraw,
        teamSide: side,
        totalHeads,
        winningHeads,
        losingHeads,
      }) : 0;

      const selfFee = fpH + (a.isDrinks ? drinksFeePerHead : 0);
      const guestFee = (isPlayer ? (a.guestCount || 0) * fpH : 0) + (a.isDrinks ? (a.drinksGuestCount || 0) : 0) * drinksFeePerHead;
      const totalFee = Math.round(selfFee + guestFee);

      const noteText = !isPlayer && a.isDrinks
        ? ((a.drinksGuestCount || 0) > 0 ? `Chỉ uống nước (+${a.drinksGuestCount} bạn)` : "Chỉ uống nước")
        : ((a.guestCount || 0) > 0
          ? `Bạn: ${a.guestCount} người (+${Math.round(guestFee).toLocaleString("vi-VN")}đ)`
          : null);

      const existingRecord = existingRecords.find(r => r.memberId === a.memberId);

      const attendanceUpdate = prisma.matchAttendance.update({
        where: { id: a.id },
        data: {
          feeAssigned: isPlayer ? fpH * (1 + (a.guestCount || 0)) : 0,
          drinksFeeAssigned: (a.isDrinks ? 1 + (a.drinksGuestCount || 0) : 0) * drinksFeePerHead,
        },
      });

      const recordOperation = existingRecord
        ? (existingRecord.status !== RecordStatus.PAID
            ? prisma.paymentRecord.update({
                where: { id: existingRecord.id },
                data: {
                  amountRequired: totalFee,
                  status: totalFee === 0 ? RecordStatus.WAIVED : existingRecord.status,
                  note: noteText,
                },
              })
            : null)
        : prisma.paymentRecord.create({
            data: {
              sessionId: paySession.id,
              memberId: a.memberId,
              amountRequired: totalFee,
              status: totalFee === 0 ? RecordStatus.WAIVED : RecordStatus.PENDING,
              note: noteText,
            },
          });

      return Promise.all([attendanceUpdate, recordOperation].filter(Boolean));
    })
  );


  return NextResponse.json({ data: paySession }, { status: 200 });
}
