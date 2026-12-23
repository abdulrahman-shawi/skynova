import { PrismaPg } from "@prisma/adapter-pg";
import { PrismaClient } from "../generated/prisma/index.js";

const oldUrl = process.env.OLD_DATABASE_URL;
const newUrl = process.env.NEW_DATABASE_URL;

if (!oldUrl || !newUrl) {
  console.error("Missing OLD_DATABASE_URL or NEW_DATABASE_URL env vars");
  process.exit(1);
}

const oldPrisma = new PrismaClient({ adapter: new PrismaPg({ connectionString: oldUrl }) });
const newPrisma = new PrismaClient({ adapter: new PrismaPg({ connectionString: newUrl }) });

const toArray = (v) => (Array.isArray(v) ? v : []);

async function resetSerialSequence(tx, tableName) {
  await tx.$executeRawUnsafe(
    `SELECT setval(pg_get_serial_sequence('"${tableName}"', 'id'), COALESCE((SELECT MAX(id) FROM "${tableName}"), 1), true);`
  );
}

async function main() {
  console.log("Exporting from OLD database...");
  const data = {};
  const entries = [
    ["permissions", (p) => p.permission],
    ["users", (p) => p.user],
    ["categories", (p) => p.category],
    ["products", (p) => p.product],
    ["productImages", (p) => p.productImage],
    ["warehouses", (p) => p.warehouse],
    ["productStocks", (p) => p.productStock],
    ["stockMovements", (p) => p.stockMovement],
    ["userTargets", (p) => p.userTarget],
    ["userActivityTargets", (p) => p.userActivityTarget],
    ["targetProducts", (p) => p.targetProduct],
    ["trackingCompanies", (p) => p.trakingCompany],
    ["generalSettings", (p) => p.generalSetting],
    ["customers", (p) => p.customer],
    ["messages", (p) => p.message],
    ["orders", (p) => p.order],
    ["orderItems", (p) => p.orderItem],
    ["shippings", (p) => p.shipping],
    ["expenses", (p) => p.expense],
    ["employeeSalaryAdjustments", (p) => p.employeeSalaryAdjustment],
    ["employeeMonthlyNotes", (p) => p.employeeMonthlyNote],
    ["warranties", (p) => p.warranty],
    ["wholesaleWarranties", (p) => p.wholesaleWarranty],
    ["wholesaleCustomers", (p) => p.wholesaleCustomer],
    ["wholesaleVisits", (p) => p.wholesaleVisit],
    ["productWholesalePriceTiers", (p) => p.productWholesalePriceTier],
    ["wholesaleOrders", (p) => p.wholesaleOrder],
    ["wholesaleOrderItems", (p) => p.wholesaleOrderItem],
    ["adPageVisits", (p) => p.adPageVisit],
    ["productLandingPages", (p) => p.productLandingPage],
    ["reviews", (p) => p.review],
    ["pages", (p) => p.page],
    ["heroSlides", (p) => p.heroSlide],
    ["affiliateLinks", (p) => p.affiliateLink],
    ["offers", (p) => p.offer],
    ["offerDiscounts", (p) => p.offerDiscount],
    ["commissions", (p) => p.commission],
    ["affiliateWalletTransfers", (p) => p.affiliateWalletTransfer],
    ["chatConversations", (p) => p.chatConversation],
    ["chatParticipants", (p) => p.chatParticipant],
    ["chatMessages", (p) => p.chatMessage],
    ["pushSubscriptions", (p) => p.pushSubscription],
    ["aiAssistants", (p) => p.aIAssistant],
    ["aiPendingInfos", (p) => p.aIPendingInfo],
    ["aiEscalations", (p) => p.aIEscalation],
    ["aiLogs", (p) => p.aILog],
    ["aiReports", (p) => p.aIReport],
    ["coupons", (p) => p.coupon],
    ["whatsAppConversations", (p) => p.whatsAppConversation],
    ["whatsAppMessages", (p) => p.whatsAppMessage],
    ["orderStatusLogs", (p) => p.orderStatusLog],
    ["purchaseInvoices", (p) => p.purchaseInvoice],
    ["purchaseInvoiceItems", (p) => p.purchaseInvoiceItem],
  ];

  const exported = await Promise.all(
    entries.map(([, accessor]) => accessor(oldPrisma).findMany())
  );
  entries.forEach(([key], i) => {
    data[key] = exported[i];
    console.log(`  ${key}: ${exported[i].length} rows`);
  });

  const customerLinkRows = await oldPrisma.customer.findMany({
    select: { id: true, users: { select: { id: true } } },
  });
  const permissionLinkRows = await oldPrisma.permission.findMany({
    select: { id: true, allowedWarehouses: { select: { id: true } } },
  });
  data.customerUserLinks = customerLinkRows.flatMap((row) =>
    row.users.map((u) => ({ customerId: row.id, userId: u.id }))
  );
  data.permissionWarehouseLinks = permissionLinkRows.flatMap((row) =>
    row.allowedWarehouses.map((w) => ({ permissionId: row.id, warehouseId: w.id }))
  );

  console.log("\nImporting into NEW database...");
  for (let attempt = 1; attempt <= 5; attempt++) {
    try {
      await newPrisma.$queryRawUnsafe("SELECT 1");
      await runImport(newPrisma, data);

      console.log("\nDone. Verifying row counts on NEW database...");
      for (const [key, accessor] of entries) {
        const count = await accessor(newPrisma).count();
        const expected = data[key].length;
        const status = count === expected ? "OK" : `MISMATCH (expected ${expected})`;
        console.log(`  ${key}: ${count} ${status}`);
      }

      await oldPrisma.$disconnect();
      await newPrisma.$disconnect();
      console.log("\nTransfer completed successfully.");
      break;
    } catch (e) {
      console.log(`  Import attempt ${attempt} failed: ${e.message}`);
      if (attempt === 5) throw e;
      console.log("  Retrying in 10s...");
      await new Promise((r) => setTimeout(r, 10000));
    }
  }
}

async function runImport(client, data) {
  await client.$transaction(async (tx) => {
    await tx.commission.deleteMany();
    await tx.orderStatusLog.deleteMany();
    await tx.orderItem.deleteMany();
    await tx.order.deleteMany();
    await tx.wholesaleWarranty.deleteMany();
    await tx.wholesaleOrderItem.deleteMany();
    await tx.wholesaleOrder.deleteMany();
    await tx.wholesaleVisit.deleteMany();
    await tx.wholesaleCustomer.deleteMany();
    await tx.productWholesalePriceTier.deleteMany();
    await tx.warranty.deleteMany();
    await tx.message.deleteMany();
    await tx.adPageVisit.deleteMany();
    await tx.review.deleteMany();
    await tx.productLandingPage.deleteMany();
    await tx.chatMessage.deleteMany();
    await tx.chatParticipant.deleteMany();
    await tx.chatConversation.deleteMany();
    await tx.pushSubscription.deleteMany();
    await tx.aIReport.deleteMany();
    await tx.aILog.deleteMany();
    await tx.aIEscalation.deleteMany();
    await tx.aIPendingInfo.deleteMany();
    await tx.aIAssistant.deleteMany();
    await tx.employeeMonthlyNote.deleteMany();
    await tx.coupon.deleteMany();
    await tx.whatsAppMessage.deleteMany();
    await tx.whatsAppConversation.deleteMany();
    await tx.targetProduct.deleteMany();
    await tx.userTarget.deleteMany();
    await tx.userActivityTarget.deleteMany();
    await tx.stockMovement.deleteMany();
    await tx.productImage.deleteMany();
    await tx.productStock.deleteMany();
    await tx.offerDiscount.deleteMany();
    await tx.affiliateLink.deleteMany();
    await tx.expense.deleteMany();
    await tx.employeeSalaryAdjustment.deleteMany();
    await tx.affiliateWalletTransfer.deleteMany();
    await tx.purchaseInvoiceItem.deleteMany();
    await tx.purchaseInvoice.deleteMany();
    await tx.product.deleteMany();
    await tx.category.deleteMany();
    await tx.offer.deleteMany();
    await tx.page.deleteMany();
    await tx.heroSlide.deleteMany();
    await tx.shipping.deleteMany();
    await tx.trakingCompany.deleteMany();
    await tx.generalSetting.deleteMany();
    await tx.warehouse.deleteMany();
    await tx.customer.deleteMany();
    await tx.user.deleteMany();
    await tx.permission.deleteMany();
    console.log("  Old data cleared.");

    const c = (k) => toArray(data[k]);
    if (c("permissions").length) await tx.permission.createMany({ data: c("permissions"), skipDuplicates: true });
    if (c("users").length) await tx.user.createMany({ data: c("users"), skipDuplicates: true });
    if (c("categories").length) await tx.category.createMany({ data: c("categories"), skipDuplicates: true });
    if (c("products").length) await tx.product.createMany({ data: c("products"), skipDuplicates: true });
    if (c("productImages").length) await tx.productImage.createMany({ data: c("productImages"), skipDuplicates: true });
    if (c("warehouses").length) await tx.warehouse.createMany({ data: c("warehouses"), skipDuplicates: true });

    const permLinks = data.permissionWarehouseLinks.filter(
      (l) => l.permissionId && Number.isFinite(Number(l.warehouseId))
    );
    for (let i = 0; i < permLinks.length; i += 500) {
      const chunk = permLinks.slice(i, i + 500);
      const placeholders = chunk.map((_, j) => `($${j * 2 + 1}, $${j * 2 + 2})`).join(", ");
      await tx.$executeRawUnsafe(
        `INSERT INTO "_PermissionWarehouseAccess" ("A", "B") VALUES ${placeholders} ON CONFLICT DO NOTHING`,
        ...chunk.flatMap((l) => [l.permissionId, Number(l.warehouseId)])
      );
    }

    if (c("productStocks").length) await tx.productStock.createMany({ data: c("productStocks"), skipDuplicates: true });
    if (c("stockMovements").length) await tx.stockMovement.createMany({ data: c("stockMovements"), skipDuplicates: true });
    if (c("userTargets").length) await tx.userTarget.createMany({ data: c("userTargets"), skipDuplicates: true });
    if (c("targetProducts").length) await tx.targetProduct.createMany({ data: c("targetProducts"), skipDuplicates: true });
    if (c("userActivityTargets").length) await tx.userActivityTarget.createMany({ data: c("userActivityTargets"), skipDuplicates: true });
    if (c("trackingCompanies").length) await tx.trakingCompany.createMany({ data: c("trackingCompanies"), skipDuplicates: true });
    if (c("generalSettings").length) await tx.generalSetting.createMany({ data: c("generalSettings"), skipDuplicates: true });
    if (c("shippings").length) await tx.shipping.createMany({ data: c("shippings"), skipDuplicates: true });
    if (c("employeeMonthlyNotes").length) await tx.employeeMonthlyNote.createMany({ data: c("employeeMonthlyNotes"), skipDuplicates: true });
    if (c("chatConversations").length) await tx.chatConversation.createMany({ data: c("chatConversations"), skipDuplicates: true });
    if (c("pushSubscriptions").length) await tx.pushSubscription.createMany({ data: c("pushSubscriptions"), skipDuplicates: true });
    if (c("aiAssistants").length) await tx.aIAssistant.createMany({ data: c("aiAssistants"), skipDuplicates: true });
    if (c("aiPendingInfos").length) await tx.aIPendingInfo.createMany({ data: c("aiPendingInfos"), skipDuplicates: true });
    if (c("aiEscalations").length) await tx.aIEscalation.createMany({ data: c("aiEscalations"), skipDuplicates: true });
    if (c("aiLogs").length) await tx.aILog.createMany({ data: c("aiLogs"), skipDuplicates: true });
    if (c("coupons").length) await tx.coupon.createMany({ data: c("coupons"), skipDuplicates: true });
    if (c("whatsAppConversations").length) await tx.whatsAppConversation.createMany({ data: c("whatsAppConversations"), skipDuplicates: true });
    if (c("chatParticipants").length) await tx.chatParticipant.createMany({ data: c("chatParticipants"), skipDuplicates: true });
    if (c("chatMessages").length) await tx.chatMessage.createMany({ data: c("chatMessages"), skipDuplicates: true });
    if (c("aiReports").length) await tx.aIReport.createMany({ data: c("aiReports"), skipDuplicates: true });
    if (c("whatsAppMessages").length) await tx.whatsAppMessage.createMany({ data: c("whatsAppMessages"), skipDuplicates: true });
    if (c("purchaseInvoices").length) await tx.purchaseInvoice.createMany({ data: c("purchaseInvoices"), skipDuplicates: true });
    if (c("customers").length) await tx.customer.createMany({ data: c("customers"), skipDuplicates: true });

    const custLinks = data.customerUserLinks.filter((l) => l.customerId && l.userId);
    for (let i = 0; i < custLinks.length; i += 500) {
      const chunk = custLinks.slice(i, i + 500);
      const placeholders = chunk.map((_, j) => `($${j * 2 + 1}, $${j * 2 + 2})`).join(", ");
      await tx.$executeRawUnsafe(
        `INSERT INTO "_CustomerToUser" ("A", "B") VALUES ${placeholders} ON CONFLICT DO NOTHING`,
        ...chunk.flatMap((l) => [l.customerId, l.userId])
      );
    }

    if (c("messages").length) await tx.message.createMany({ data: c("messages"), skipDuplicates: true });
    if (c("affiliateLinks").length) await tx.affiliateLink.createMany({ data: c("affiliateLinks"), skipDuplicates: true });
    if (c("orders").length) await tx.order.createMany({ data: c("orders"), skipDuplicates: true });
    if (c("orderItems").length) await tx.orderItem.createMany({ data: c("orderItems"), skipDuplicates: true });
    if (c("commissions").length) await tx.commission.createMany({ data: c("commissions"), skipDuplicates: true });
    if (c("warranties").length) await tx.warranty.createMany({ data: c("warranties"), skipDuplicates: true });
    if (c("expenses").length) await tx.expense.createMany({ data: c("expenses"), skipDuplicates: true });
    if (c("employeeSalaryAdjustments").length) await tx.employeeSalaryAdjustment.createMany({ data: c("employeeSalaryAdjustments"), skipDuplicates: true });
    if (c("affiliateWalletTransfers").length) await tx.affiliateWalletTransfer.createMany({ data: c("affiliateWalletTransfers"), skipDuplicates: true });
    if (c("wholesaleCustomers").length) await tx.wholesaleCustomer.createMany({ data: c("wholesaleCustomers"), skipDuplicates: true });
    if (c("wholesaleVisits").length) await tx.wholesaleVisit.createMany({ data: c("wholesaleVisits"), skipDuplicates: true });
    if (c("productWholesalePriceTiers").length) await tx.productWholesalePriceTier.createMany({ data: c("productWholesalePriceTiers"), skipDuplicates: true });
    if (c("wholesaleOrders").length) await tx.wholesaleOrder.createMany({ data: c("wholesaleOrders"), skipDuplicates: true });
    if (c("wholesaleOrderItems").length) await tx.wholesaleOrderItem.createMany({ data: c("wholesaleOrderItems"), skipDuplicates: true });
    if (c("purchaseInvoiceItems").length) await tx.purchaseInvoiceItem.createMany({ data: c("purchaseInvoiceItems"), skipDuplicates: true });
    if (c("wholesaleWarranties").length) await tx.wholesaleWarranty.createMany({ data: c("wholesaleWarranties"), skipDuplicates: true });
    if (c("orderStatusLogs").length) await tx.orderStatusLog.createMany({ data: c("orderStatusLogs"), skipDuplicates: true });
    if (c("adPageVisits").length) await tx.adPageVisit.createMany({ data: c("adPageVisits"), skipDuplicates: true });
    if (c("productLandingPages").length) await tx.productLandingPage.createMany({ data: c("productLandingPages"), skipDuplicates: true });
    if (c("reviews").length) await tx.review.createMany({ data: c("reviews"), skipDuplicates: true });
    if (c("pages").length) await tx.page.createMany({ data: c("pages"), skipDuplicates: true });
    if (c("heroSlides").length) await tx.heroSlide.createMany({ data: c("heroSlides"), skipDuplicates: true });
    if (c("offers").length) await tx.offer.createMany({ data: c("offers"), skipDuplicates: true });
    if (c("offerDiscounts").length) await tx.offerDiscount.createMany({ data: c("offerDiscounts"), skipDuplicates: true });

    for (const t of ["Category", "Product", "ProductImage", "Warehouse", "ProductStock", "Order", "OrderItem", "GeneralSetting", "shipping", "Expense", "ProductWholesalePriceTier", "WholesaleOrder", "WholesaleOrderItem", "order_status_logs", "purchase_invoices", "purchase_invoice_items"]) {
      await resetSerialSequence(tx, t);
    }
  }, { timeout: 3600000 });
}

main().catch(async (e) => {
  console.error("Transfer failed:", e);
  await oldPrisma.$disconnect().catch(() => {});
  await newPrisma.$disconnect().catch(() => {});
  process.exit(1);
});
