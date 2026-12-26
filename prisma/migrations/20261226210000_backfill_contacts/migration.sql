-- People who wrote in before the people directory existed (private chats only had one sender).
INSERT INTO "Contact" ("id", "workspaceId", "source", "externalRef", "displayName", "role", "createdAt", "updatedAt")
SELECT DISTINCT ON (c."workspaceId", c."endUserRef")
  'bf' || md5(c."workspaceId" || ':' || c."endUserRef"), c."workspaceId", 'telegram', c."endUserRef", c."endUserName", 'unknown', now(), now()
FROM "Conversation" c
WHERE c."endUserRef" IS NOT NULL
ORDER BY c."workspaceId", c."endUserRef", c."lastMessageAt" DESC
ON CONFLICT ("workspaceId", "source", "externalRef") DO NOTHING;
