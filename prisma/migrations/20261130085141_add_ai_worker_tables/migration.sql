-- CreateTable
CREATE TABLE "AIPendingInfo" (
    "id" TEXT NOT NULL,
    "employeeId" TEXT NOT NULL,
    "orderId" INTEGER,
    "type" TEXT NOT NULL,
    "text" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'PENDING',
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "AIPendingInfo_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "AIEscalation" (
    "id" TEXT NOT NULL,
    "employeeId" TEXT NOT NULL,
    "reason" TEXT NOT NULL,
    "summary" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'OPEN',
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "AIEscalation_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "AILog" (
    "id" TEXT NOT NULL,
    "assistantId" TEXT,
    "employeeId" TEXT,
    "conversationId" TEXT,
    "model" TEXT,
    "toolsUsed" TEXT,
    "inputTokens" INTEGER NOT NULL DEFAULT 0,
    "outputTokens" INTEGER NOT NULL DEFAULT 0,
    "costUSD" DOUBLE PRECISION NOT NULL DEFAULT 0,
    "durationMs" INTEGER NOT NULL DEFAULT 0,
    "success" BOOLEAN NOT NULL DEFAULT true,
    "error" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "AILog_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "AIPendingInfo_employeeId_idx" ON "AIPendingInfo"("employeeId");

-- CreateIndex
CREATE INDEX "AIPendingInfo_status_idx" ON "AIPendingInfo"("status");

-- CreateIndex
CREATE INDEX "AIEscalation_status_idx" ON "AIEscalation"("status");

-- CreateIndex
CREATE INDEX "AILog_employeeId_createdAt_idx" ON "AILog"("employeeId", "createdAt");

-- CreateIndex
CREATE INDEX "AILog_createdAt_idx" ON "AILog"("createdAt");

-- AddForeignKey
ALTER TABLE "AIPendingInfo" ADD CONSTRAINT "AIPendingInfo_employeeId_fkey" FOREIGN KEY ("employeeId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "AIEscalation" ADD CONSTRAINT "AIEscalation_employeeId_fkey" FOREIGN KEY ("employeeId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;
