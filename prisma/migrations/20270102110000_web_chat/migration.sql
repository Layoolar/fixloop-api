-- AlterTable
ALTER TABLE "Conversation" ADD COLUMN     "shopId" TEXT;

-- AlterTable
ALTER TABLE "ShopConnection" ADD COLUMN     "chatColor" TEXT,
ADD COLUMN     "chatEnabled" BOOLEAN NOT NULL DEFAULT true,
ADD COLUMN     "chatGreeting" TEXT,
ADD COLUMN     "chatKey" TEXT,
ADD COLUMN     "chatLinks" BOOLEAN NOT NULL DEFAULT true;

-- Shops that are already connected get their own key.
UPDATE "ShopConnection" SET "chatKey" = gen_random_uuid()::text;
ALTER TABLE "ShopConnection" ALTER COLUMN "chatKey" SET NOT NULL;

-- CreateIndex
CREATE UNIQUE INDEX "Conversation_shopId_externalChatId_key" ON "Conversation"("shopId", "externalChatId");

-- CreateIndex
CREATE UNIQUE INDEX "ShopConnection_chatKey_key" ON "ShopConnection"("chatKey");

-- AddForeignKey
ALTER TABLE "Conversation" ADD CONSTRAINT "Conversation_shopId_fkey" FOREIGN KEY ("shopId") REFERENCES "ShopConnection"("id") ON DELETE CASCADE ON UPDATE CASCADE;


-- A conversation has exactly one channel; a shop's chat box is now one of them. Demo data has none.
ALTER TABLE "Conversation" DROP CONSTRAINT "Conversation_one_channel";
ALTER TABLE "Conversation" ADD CONSTRAINT "Conversation_one_channel" CHECK (
  ("source" = 'demo' AND num_nonnulls("integrationId", "slackIntegrationId", "helpdeskId", "whatsappIntegrationId", "shopId") = 0)
  OR num_nonnulls("integrationId", "slackIntegrationId", "helpdeskId", "whatsappIntegrationId", "shopId") = 1
);
