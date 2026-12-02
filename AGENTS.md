# SKYNOVA CRM — Agent Guide

> This file is intended for AI coding agents. It describes the project architecture, conventions, and critical details you need before modifying code.

---

## Project Overview

**SKYNOVA CRM** is a full-stack CRM / ERP web application built with Next.js 14 (App Router). It supports multi-role user management, order lifecycle tracking, warehouse inventory across two countries (Turkey and Syria), employee targets & salaries, expense tracking, customer management, analytics, and an e-commerce affiliate platform.

The UI is primarily **Arabic** and rendered **RTL** (`dir="rtl"`). Most user-facing labels, toast messages, and inline comments are in Arabic. Code identifiers (variables, functions, filenames) remain in English.

---

## Technology Stack

| Layer | Technology |
|-------|------------|
| Framework | Next.js 14.2.35 (App Router) |
| Language | TypeScript 5 (strict mode) |
| UI Library | React 18 |
| Styling | Tailwind CSS 3.4.1 |
| Database | PostgreSQL |
| ORM | Prisma 7.3.0 (custom output: `generated/prisma`) |
| Auth | JWT (`jose`) + `bcryptjs` + HTTP-only cookie (`skynova`) |
| State Management | Zustand (minimal stores) |
| Forms | React Hook Form + Zod |
| Charts | Recharts + Tremor |
| PDF/Print | `jspdf`, `jspdf-autotable`, `html2canvas`, `react-to-print` |
| PWA | `@ducanh2912/next-pwa` |
| Image Storage | `@vercel/blob` |
| Cron | `node-cron` (server-side monthly target freeze) |

---

## Project Structure

```
app/                    # Next.js App Router
  api/                  # API routes (login, users, permissions, settings, orders)
  dashboard/            # Protected dashboard pages
    layout.tsx          # Dashboard shell (Sidebar + Navbar, RTL, ThemeProvider)
    page.tsx            # Main dashboard (analytics, targets, activity)
    analytics/
    categories/
    collections/
    customers/
    coupons/
    employee-salaries/
    expenses/
    inventories/
    invoices/           # فواتير الشراء (توريد كميات للمخزون فوراً)
    move-product/
    movements/          # سجل الحركات (حركات المخزون + تغيير حالات الطلبات، للأدمن)
    orders/
    permissions/
    products/
    settings/
    shipping/
    users/
    warranty/
  layout.tsx            # Root layout (fonts, AuthProvider, Toaster)
  page.tsx              # Login page (redirects to /dashboard if session exists)
  manifest.ts           # PWA manifest

server/                 # Server Actions (`'use server'`)
  user.ts               # Auth, user CRUD, targets, impersonation
  order.ts              # Order CRUD, stock adjustments, analytics helpers
  customer.ts
  product.ts
  category.ts
  warehouse.ts
  shipping.ts
  expenses.ts
  analytics.ts
  image.ts              # Vercel Blob image upload
  collections.ts
  coupon.ts             # Coupon CRUD (name, code, discount, usage limit)
  employee-salaries.ts
  warranty.ts
  wholesale-warranty.ts
  invoices.ts          # فواتير الشراء + سجل الحركات (getMovementLogs للأدمن)
  move.ts
  general-settings.ts

components/             # React components
  pages/                # Page-specific sections
  shared/               # Reusable cross-page components (DataTable, DynamicForm, etc.)
  system/               # Toaster providers
  ui/                   # Low-level UI primitives (Button, Modal, Inputs, Cards)
  navbar.tsx
  sidebar.tsx

orders/                 # Order domain split out from components/
  OrderTable.tsx
  SearchAndFilter.tsx
  ShippingModal.tsx
  StatusCards.tsx
  ViewOrder.tsx
  ViewOrderCustomer.tsx
  orderHelpers.ts
  orderPdf.ts
  useOrderData.ts
  useOrderExport.ts
  useOrderFilters.ts
  useOrderForm.ts

lib/                    # Utilities & configuration
  auth.ts               # JWT encrypt/decrypt (uses hardcoded secret key)
  prisma.ts             # PrismaClient with pg adapter
  utils.ts              # cn() (Tailwind merge), permission helpers, phone formatter
  type.ts               # Shared TypeScript interfaces (User, Permission, NavItem)
  themeProvider.tsx     # Re-exports next-themes provider
  cron.ts               # Monthly target freeze cron job

context/
  AuthContext.tsx       # React context: auth state, impersonation, refreshUser

store/
  customer.ts           # Zustand store for order cash/grand-total state

prisma/
  schema.prisma         # Full schema (Users, Orders, Products, Affiliates, etc.)
  migrations/           # Prisma migrations
```

---

## Build & Development Commands

```bash
# Install dependencies
npm install

# Dev server (runs on port 4000)
npm run dev

# Production build
npm run build

# Start production server
npm run start

# Lint
npm run lint
```

> **Note:** There is no test suite configured in this project. `npm run lint` maps to `next lint`.

---

## Database & Migrations

The project uses **PostgreSQL** via Prisma with the `@prisma/adapter-pg` adapter. The Prisma client is generated to `generated/prisma/`.

```bash
# Generate Prisma client
npx prisma generate

# Create a migration
npx prisma migrate dev --create-only

# Deploy migrations
npx prisma migrate deploy
```

Connection is configured via `DATABASE_URL` in `.env`. A `prisma.config.ts` file is also present for Prisma's new configuration format.

**Important models:** `User`, `Permission`, `Order`, `OrderItem`, `Product`, `ProductStock`, `Warehouse`, `Customer`, `Expense`, `Shipping`, `Warranty`, `WholesaleWarranty`, `Page`, `AffiliateLink`, `Commission`, `StockMovement`, `OrderStatusLog`, `PurchaseInvoice`, `PurchaseInvoiceItem`, `ChatConversation`, `ChatParticipant`, `ChatMessage`.

**Warehouse access control:** The `Permission` ↔ `Warehouse` many-to-many relation (`allowedWarehouses` / `allowedPermissions`, join table `_PermissionWarehouseAccess`) restricts which warehouses a role may access. An empty list means access to all warehouses. Managed from the permissions page (`app/dashboard/permissions/page.tsx`) via `/api/permissions`; enforced for orders (`server/order.ts`), wholesale orders (`server/wholesale-order.ts`), and the products page (`app/dashboard/products/page.tsx`) — admins bypass all checks. The client user payload (`/api/users/get`, `/api/users/impersonate/[id]`) includes `permission.allowedWarehouses`. Warehouse **lists shown to end users** (orders, wholesale orders, products pages) must come from `getAllowedWarehouses()` in `server/warehouse.ts`, which filters by the session user's `allowedWarehouses`; the unfiltered `getWarehouse()` is reserved for admin screens (permissions, inventories).

---

## Authentication & Authorization

- **Session:** JWT stored in an HTTP-only cookie named `skynova`. Expires in 30 days.
- **Middleware (`middleware.ts`):**
  - Redirects unauthenticated users from `/dashboard/*` to `/`.
  - Redirects authenticated users from `/` to `/dashboard`.
- **Roles:** `ADMIN`, `MANAGER`, `STAFF`.
- **Permissions:** Granular CRUD permissions per module (products, orders, customers, employees, expenses, categories, permissions, pages, analytics). Admins bypass all permission checks.
- **Impersonation:** Admins can impersonate other users via `?asUser=<id>` query param or session storage key `skynova_as_user_id`. Stop impersonation with `?asUser=me`.

### Security Considerations
- **JWT secret is hardcoded** in `lib/auth.ts` as `"secret"`. In production this should be moved to `process.env.JWT_SECRET`.
- No visible rate-limiting or CSRF token implementation.
- Passwords are hashed with `bcryptjs`.

---

## Code Style Guidelines

1. **TypeScript:** Strict mode enabled. Write types for all function inputs/outputs.
2. **Path Aliases:** Use `@/` for imports from the project root (e.g., `@/lib/prisma`, `@/components/ui/button`).
3. **Server vs Client:**
   - Default to **Server Components**.
   - Mark interactive components with `'use client'`.
   - Mark server-only data mutations with `'use server'`.
4. **Styling:** Tailwind CSS. Use `cn()` from `@/lib/utils` for conditional class merging.
5. **RTL:** Dashboard layout sets `dir="rtl"`. All forms, tables, and modals should remain RTL-aware.
6. **Language:** UI text and comments are mostly **Arabic**. Keep new user-facing text in Arabic to match the existing UX.
7. **Forms:** Use `DynamicForm` + `FormInput` / `select-form` + Zod schemas.
8. **Toast Feedback:** Use `react-hot-toast` with Arabic messages (`toast.success("...")`, `toast.error("...")`).

---

## Key Architectural Patterns

### Server Actions
Heavy business logic lives in `server/*.ts` files as async exported functions with `'use server'`. These are imported directly into Server Components or called from Client Components for mutations.

### API Routes
Lightweight API routes exist under `app/api/` for specific needs (login, logout, impersonation, user profile, settings data-transfer, WhatsApp sharing).

### Stock Management
Orders affect stock in real time via `applyOrderStockChange` in `server/order.ts`:
- Sold/delivered statuses **decrease** stock.
- Cancelled/returned statuses **restore** stock.
- Warehouses are located in either Turkey or Syria; stock lookups fall back by location name when `warehouseId` is absent.

### Stock Movement & Order Status Logs
Every stock change logs a `StockMovement` row with the acting employee (`userId`, nullable) and an Arabic `reason`:
- Orders (retail `server/order.ts` / wholesale `server/wholesale-order.ts`): create/update/delete/status transitions log `OUT`/`IN`/`RETURN` movements via `applyOrderStockChange` (which accepts `userId` + `reason` args).
- Warranties (retail + wholesale) and manual movements (`server/move.ts`) also attach the session user.
- Status changes write to `OrderStatusLog` (one table for both `Order` and `WholesaleOrder` via nullable `orderId`/`wholesaleOrderId`; `oldStatus` is null on creation). Logged in `createOrder`/`updateOrder`/`updateStaus` and their wholesale twins.
- The admin-only page `/dashboard/movements` (`getMovementLogs()` in `server/invoices.ts`) renders both logs.

### Purchase Invoices (فواتير الشراء)
`server/invoices.ts` + page `app/dashboard/invoices`: a purchase invoice (`PurchaseInvoice` + `PurchaseInvoiceItem`) immediately increments `ProductStock` per item inside a transaction and logs an `IN` `StockMovement` with the employee. Gated by the `viewInvoices`/`addInvoices` permission flags (added to `Permission`, the permissions UI row suffix `Invoices`, and the `/api/permissions` POST/PUT routes).

### Warranty
Warranty records (`server/warranty.ts`) now require a **warehouse** and **quantity** for every type:
- Creating a warranty decrements stock from the selected warehouse and logs a `StockMovement` of type `OUT`.
- `REPLACEMENT` warranties create a matching `Order` record and store its id on the warranty.
- Deleting a warranty restores the quantity to the linked warehouse. For replacements, the linked order is deleted first; for `DAMAGED`/`MAINTENANCE`, a `StockMovement` of type `RETURN` is also logged.
- `customerId` is optional. The customer field is hidden for `DAMAGED` and optional for `MAINTENANCE`, but it is still required for `REPLACEMENT` because an order must be linked to a customer.

### Wholesale Warranty
The wholesale warranty (`server/wholesale-warranty.ts`, page `app/dashboard/wholesale-warranty/page.tsx`, model `WholesaleWarranty`) mirrors the retail warranty but for wholesale customers:
- It selects from `WholesaleCustomer` records and links to `WholesaleOrder` instead of `Order`.
- `REPLACEMENT` warranties create a `WholesaleOrder` (order number `WHL-...`, status `PENDING`, fully discounted so `finalAmount = 0`), which appears under "طلب جديد" on the wholesale orders page (`/dashboard/wholesale-orders`).
- Stock effects, `StockMovement` logging, and edit/delete restore logic are identical to the retail warranty (reasons are suffixed with "كفالة جملة").
- It reuses the retail warranty permissions (`viewWarranty` / `addWarranty` / `editWarranty` / `deleteWarranty`); the sidebar entry "كفالة الجملة" is gated by `viewWarranty`.

### Product Archiving (أرشفة المنتجات)
The `Product.isArchived` flag (default `false`) archives products without deleting them. It is toggled from the products page (`/dashboard/products`, requires `editProducts`) via `toggleProductArchive()` in `server/product.ts`. Archived products are excluded from every product picker: purchase invoices (`getPurchaseInvoiceData`), retail/wholesale order catalogs (`getProductCatalog`, `getWholesaleProductCatalog`), warranties (retail + wholesale), stock moves (`getInventoryData`), offers, affiliate links, and the public store/ad/affiliate product pages. The products page hides archived products by default; enable the "عرض المنتجات المؤرشفة" checkbox to see them (with a "مؤرشف" badge) and restore them. Historical data (existing orders, analytics, reports) still includes archived products — only selection lists are filtered.

### Internal Communication Hub (مركز التواصل الداخلي)
`server/chat.ts` + page `app/dashboard/communication/page.tsx` implement internal chat between system users (ADMIN / MANAGER / STAFF; AFFILIATE users are excluded):
- Models: `ChatConversation` (`DIRECT` | `GROUP` with optional `department`), `ChatParticipant` (per-user `lastReadAt` drives unread counts; `ADMIN` | `MEMBER` role), `ChatMessage` (`TEXT` | `IMAGE` | `FILE`). Attachments upload to Vercel Blob under `chat/` (25MB cap) via `uploadChatAttachment`.
- Access is gated by the `viewMessages` permission flag; sending messages / creating direct chats requires `addMessages`; **group creation is restricted to ADMIN + MANAGER** (`accountType === "MANAGER"`). Flags are wired into `Permission`, the permissions page (التواصل الداخلي section via `SinglePermissionBox`), and the `/api/permissions` POST/PUT routes. The sidebar entry "مركز التواصل" sits under "التواصل الداخلي" and is gated by `viewMessages`.
- Direct 1-on-1 conversations are reused via `getOrCreateDirectConversation` (unique per user pair). Message senders are `SetNull` on user deletion so conversation history survives.
- Instant notifications: `GET /api/chat/poll` (cookie-authed, `getChatUnreadSnapshot`) returns the total unread count plus per-conversation unread + last-message preview; the page polls it every 5s, updates badges/previews, and auto-refreshes the open conversation. The page also supports search within a conversation and conversation-list search.
- **Web Push (خارج الصفحة)**: `lib/push.ts` (`web-push`) sends pushes to `PushSubscription` rows (one per device, VAPID keys in `.env`: `VAPID_PUBLIC_KEY`/`VAPID_PRIVATE_KEY`, public key also exposed as `NEXT_PUBLIC_VAPID_PUBLIC_KEY`). Fired from `sendChatMessage` for other participants; the custom service worker (`worker/index.js`, wired via `customWorkerSrc: "worker"` in `next.config.mjs`) renders the notification and focuses/opens `/dashboard/communication?chat=<id>` on click. Users subscribe/unsubscribe from the bell toggle in the hub page (`savePushSubscription`/`deletePushSubscription` in `server/chat.ts`). Works on desktop browsers and Android; **iOS Safari requires the PWA to be installed to the home screen**. In-page sound alerts use a shared `AudioContext` unlocked on first user interaction (`pointerdown`/`touchstart`).
- **AI Virtual Employees (الموظفون الافتراضيون)**: an AI employee is a normal `User` row plus an `AIAssistant` row (`systemPrompt`, `model`, `roleTitle`, `isActive`). `server/ai.ts` (`requestAIReply`) calls the Anthropic Messages API **server-side only** (`ANTHROPIC_API_KEY` env var, never `NEXT_PUBLIC_*`) with the assistant's system prompt + last 20 messages (AI messages mapped to `assistant` role, humans prefixed with their name), then saves the reply as a `ChatMessage` from the AI user and pushes to human participants. The client calls `requestAIReply` after sending a message in a DIRECT conversation whose peer has `peerIsAI` (shows a "يكتب الآن..." indicator). Anti-duplicate guard: replies are skipped when the last message is already the AI's. Seeded via `node scripts/create-ai-assistants.mjs` (trial: Layla/HR; `--all` adds all three; `--only=<name>` targets one). AI users get the "AI Assistant" permission role by default (`viewMessages` only — read-only, they cannot modify CRM data). AI contacts are always chat-eligible and show an "AI" badge in the hub UI.
- **AI Agents admin page (الوكلاء الافتراضيون)**: `/dashboard/ai-agents` (`server/ai-agents.ts`) is **ADMIN-only** (sidebar entry gated by `isAdmin`). Admins can create agents (username, roleTitle, system prompt, model choice, and a **full permission matrix** — a dedicated `Permission` row `AI: <name>` is created per agent), edit prompt/model/roleTitle/permission matrix, and activate/deactivate. Existing agents (Layla, Mohammed) can be edited there too. Agents created by the older seed script share one generic `AI Assistant` role (`viewMessages` only); when permissions are saved for such an agent, `updateAIAgent` creates a dedicated `AI: <name>` row and re-links the user, leaving the shared role (and other agents on it) untouched. Note: the agent's own permission flags do not drive the tool engine — tool permissions are enforced against the human employee chatting with the agent.
- **Mohammed tool engine (الموظف الرقمي)**: `server/ai.ts` runs an Anthropic **tool-use loop** (max 5 iterations, 60s timeout, `@anthropic-ai/sdk`) with **read-only tools**: `get_order_status` (sales staff see only their own orders; warehouse/admin see all), `get_product_stock` (everyone), `get_my_sales` (own sales only), `list_delayed_orders` (warehouse/admin only), `save_pending_info` (writes `AIPendingInfo`, never modifies orders), `escalate_to_owner` (writes `AIEscalation` + push to ADMINs). Permissions are enforced **in code against the human employee's permission flags**, never by prompt. Every call is logged to `AILog` (tools used, input/output tokens, estimated USD cost, duration, errors — never the API key); a per-employee cap of 30 AI replies/hour applies; `AIAssistant.isActive` is the kill switch. The system prompt is enriched at runtime with the employee's name, job title, and today's date.
- **Proactive AI messages**: `lib/ai-proactive.ts` (plain server module) posts messages from Mohammed into DIRECT chat conversations (+ push). Wired in `lib/cron.ts`: daily report question to sales staff at 17:30 Sat–Thu, hourly delayed-shipping check (>3 days → warehouse staff / users named ماسة/حمزة, deduped per order per day), owner daily summary at 18:30 Sat–Thu. `server/order.ts#updateStaus` fires `askOrderCancelReason` (fire-and-forget) when an order becomes cancelled/returned. Note: node-cron needs a persistent Node process — on Vercel use Vercel Cron hitting an API route instead if these jobs must run reliably in production.
- **AI daily reports workspace (تقارير الوكيل اليومية)**: `/dashboard/ai-reports` (ADMIN-only, sidebar entry "تقارير الوكيل") lists `AIReport` rows (`assistantId` nullable FK with `SetNull`, `title`, `content`, `reportDate`). `lib/ai-reports.ts#generateDailyAIReport` collects real daily stats (orders by status, delivered sum, delayed >3 days, open escalations, pending info, top 5 employees), drafts an Arabic report, optionally polishes it with the agent's model (30s timeout, retired-model fallback to `claude-haiku-4-5`, silent fallback to the template draft), upserts one report per day (`reportDate` at local midnight), and pushes to all ADMINs. Triggered by: Vercel Cron `GET /api/cron/ai-daily-report` (schedule in `vercel.json`, guarded by `Authorization: Bearer $CRON_SECRET` — the env var must be set in Vercel), node-cron daily at 19:00 in `lib/cron.ts` (persistent servers), and the "توليد تقرير اليوم الآن" button via `generateAIReportNow()` in `server/ai-reports.ts`.

### Cron Jobs
`lib/cron.ts` runs a monthly job (1st of month at 00:00 UTC) that deactivates active `UserTarget` records. It is imported in the root layout so it initializes once per server process.

### Shipping Company Portal
The `shipping` model has a `password` column (default `"1234567"`), settable from the shipping dashboard page (`app/dashboard/shipping/page.tsx`). Shipping companies log in at `/shipping-login` (company name + password) via the `shippingLogin` server action in `server/shipping.ts`, which sets an HTTP-only JWT cookie `skynova_shipping`. `/shipping-orders` shows only that company's orders via `getMyShippingOrders()` (validates the cookie server-side). Both pages are public standalone routes outside `/dashboard`, so `middleware.ts` does not guard them — auth is enforced inside the server actions. Passwords are stored in plaintext (matches the requested default value).

### Fatih Cargo Integration
The shipping company named exactly **"الفاتح"** (`FATIH_COMPANY_NAME` in `lib/fatih.ts` — not in `server/shipping.ts`, since `'use server'` files may only export async functions) is linked to the external Fatih Cargo API (`https://fatihcargo.com/api/v1`). Auth is a Bearer token from `FATIH_API_TOKEN` in `.env` (server-side only).

- Shipping details modal (`app/dashboard/shipping/page.tsx`) shows a "طلبات الفاتح" section for that company, fetched live from `GET /shipping/orders` via `getFatihOrders()`.
- In the orders page shipping modal (`orders/ShippingModal.tsx`), selecting "الفاتح" loads dropdowns (cities, units, weights, sizes) via `getFatihFormOptions()` (`GET /shipping/reference/cities`, `/reference/units`, `/reference/categories?type=weight|size`) and shows all fields required by the Fatih create-shipment API (sender/receiver names, phones, addresses, package count, order value, price, insurance/fee checkboxes, note — see the exported `FatihShipmentInput` type), prefilled from the order and editable. The modal also offers a fee-estimate button via `getFatihPricing()` (`POST /shipping/pricing`, uses the target city as `city_id`) that can apply the estimated `far` to the shipping price. On save, `updateOrderShippingFromTable` in `server/order.ts` auto-creates the shipment via `createFatihShipment()` (`POST /shipping/orders`) using those values (falling back to order-derived fields when left empty).
- `Order` has nullable Fatih columns (`fatihOrderId`, `fatihQrCode`, `fatihCode`, `fatihCitySourceId`, `fatihCityTargetId`, `fatihUnitId`, `fatihWeightId`, `fatihSizeId` — migration `20260829144206_add_fatih_fields_to_order`), included in `orderBaseSelect`. If the Fatih API call fails, the local shipping data is still saved and the response carries `partiallySaved: true`.

---

## Deployment Notes

- The project includes PWA configuration (`next-pwa`) with service worker generation to `public/`.
- Vercel deployment is implied by the presence of `.vercel/` and `@vercel/blob` usage.
- `dev.db` exists in the repo but the app targets PostgreSQL in production.

---

## Quick Checklist Before Editing

- [ ] Does the file need `'use client'` or `'use server'`?
- [ ] Are you using `@/` aliases instead of relative `../../` paths?
- [ ] Are permission checks applied for non-admin users (`hasPermission` / `isAdmin`)?
- [ ] Is user-facing text in Arabic?
- [ ] Did you verify the Prisma schema reflects any new fields?
- [ ] Did you run `npx prisma generate` after schema changes?
