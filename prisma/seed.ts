import { PrismaClient, Role } from "@prisma/client";
import { config } from "dotenv";
import { PrismaPg } from "@prisma/adapter-pg";
import { Pool } from "pg";

config({ path: ".env.local" });

const connectionString = process.env.DIRECT_URL ?? process.env.DATABASE_URL!;
const pool = new Pool({ connectionString });
const adapter = new PrismaPg(pool);
const prisma = new PrismaClient({ adapter });

async function main() {
  // THAY EMAIL CỦA BẠN VÀO ĐÂY
  const ADMIN_EMAIL = process.env.ADMIN_EMAIL;

  if (!ADMIN_EMAIL) {
    console.error("❌ Lỗi: Chưa cấu hình biến ADMIN_EMAIL trong file .env.local");
    process.exit(1);
  }

  console.log("🚀 Bắt đầu dọn dẹp và seed dữ liệu...");

  // Xóa bản ghi lỗi placeholder
  await prisma.allowedEmail.deleteMany({ where: { email: "[EMAIL_ADDRESS]" } });
  await prisma.user.deleteMany({ where: { email: "[EMAIL_ADDRESS]" } });

  // Xóa bản ghi User của admin (nếu đã lỡ tạo ở lần seed trước) để NextAuth tạo mới sạch sẽ
  await prisma.user.deleteMany({ where: { email: ADMIN_EMAIL } });

  // Thêm email admin vào whitelist
  const allowed = await prisma.allowedEmail.upsert({
    where: { email: ADMIN_EMAIL },
    update: {
      label: "Đội trưởng (Admin)",
    },
    create: {
      email: ADMIN_EMAIL,
      label: "Đội trưởng (Admin)",
    },
  });

  console.log(`✅ Đã thêm email ${allowed.email} vào whitelist.`);

  // Seed cấu hình mặc định cho Vòng Quay May Mắn vào SystemSetting
  const defaultWheelOptions = [
    { id: "1", label: "Cùng đội binzuy", icon: "👑", color: "#1e3a8a", weight: 27, rewardType: "NONE" },
    { id: "2", label: "Được làm MOTM trận sau", icon: "⭐", color: "#d97706", weight: 8, rewardType: "MOTM_NEXT_MATCH" },
    { id: "3", label: "Đen thế lần sau nhé", icon: "⚽", color: "#1e293b", weight: 27, rewardType: "NONE" },
    { id: "4", label: "Voucher 5k tiền sân", icon: "💵", color: "#065f46", weight: 22, rewardType: "DISCOUNT_5K", discountAmount: 5000 },
    { id: "5", label: "Voucher 20k tiền sân", icon: "💎", color: "#312e81", weight: 5, rewardType: "DISCOUNT_20K", discountAmount: 20000 },
    { id: "6", label: "Voucher 10k tiền sân", icon: "🎁", color: "#991b1b", weight: 11, rewardType: "DISCOUNT_10K", discountAmount: 10000 },
  ];

  await prisma.systemSetting.upsert({
    where: { key: "WHEEL_OPTIONS" },
    update: {}, // Không đè cấu hình nếu admin đã chỉnh sửa trong app
    create: {
      key: "WHEEL_OPTIONS",
      value: defaultWheelOptions,
    },
  });

  console.log("✅ Đã seed cấu hình phần thưởng vòng quay vào database.");
}

main()
  .catch((e) => {
    console.error("❌ Lỗi khi seed:", e);
    process.exit(1);
  })
  .finally(async () => {
    await prisma.$disconnect();
    pool.end();
  });
