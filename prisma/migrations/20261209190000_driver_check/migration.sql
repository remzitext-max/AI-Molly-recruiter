ALTER TABLE "SystemSetting" ADD COLUMN "driverCheckChatIds" TEXT NOT NULL DEFAULT '';
ALTER TABLE "SystemSetting" ADD COLUMN "telegramUpdateOffset" INTEGER NOT NULL DEFAULT 0;
ALTER TABLE "SystemSetting" ADD COLUMN "telegramSeenChats" TEXT NOT NULL DEFAULT '';

CREATE TABLE "TelegramMedia" (
    "id" TEXT NOT NULL,
    "chatId" TEXT NOT NULL,
    "messageId" INTEGER NOT NULL,
    "mediaGroupId" TEXT,
    "kind" TEXT NOT NULL,
    "fileId" TEXT NOT NULL,
    "fileName" TEXT,
    "caption" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "TelegramMedia_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "TelegramMedia_chatId_messageId_key" ON "TelegramMedia"("chatId", "messageId");
CREATE INDEX "TelegramMedia_chatId_mediaGroupId_idx" ON "TelegramMedia"("chatId", "mediaGroupId");

CREATE TABLE "DriverCheck" (
    "id" TEXT NOT NULL,
    "chatId" TEXT NOT NULL,
    "cardMessageId" INTEGER NOT NULL,
    "mediaGroupId" TEXT,
    "driverName" TEXT,
    "cardText" TEXT NOT NULL,
    "photosChecked" BOOLEAN NOT NULL DEFAULT false,
    "pdfsChecked" TEXT NOT NULL DEFAULT '',
    "photoData" JSONB,
    "reportData" JSONB,
    "botMessageIds" TEXT NOT NULL DEFAULT '',
    "eContactAt" TIMESTAMP(3),
    "safetyReply" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "DriverCheck_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "DriverCheck_chatId_cardMessageId_key" ON "DriverCheck"("chatId", "cardMessageId");
