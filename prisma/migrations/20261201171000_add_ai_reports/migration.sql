-- CreateTable
CREATE TABLE "AIReport" (
    "id" TEXT NOT NULL,
    "assistantId" TEXT,
    "title" TEXT NOT NULL,
    "content" TEXT NOT NULL,
    "reportDate" TIMESTAMP(3) NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "AIReport_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "AIReport_reportDate_idx" ON "AIReport"("reportDate");

-- AddForeignKey
ALTER TABLE "AIReport" ADD CONSTRAINT "AIReport_assistantId_fkey" FOREIGN KEY ("assistantId") REFERENCES "AIAssistant"("id") ON DELETE SET NULL ON UPDATE CASCADE;
