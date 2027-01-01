import type { Db } from "../db.js";

/**
 * Articles worth comparing with a question. A shop can bring thousands of products, so those are
 * narrowed in the database to ones that share a word; they never crowd out the team's own articles.
 */
export async function articleCandidates(db: Db, workspaceId: string, question: Set<string>, take: number) {
  const select = { title: true, body: true, tags: true } as const;
  const longest = [...question].sort((a, b) => b.length - a.length).slice(0, 12);
  const [own, products] = await Promise.all([
    db.knowledgeArticle.findMany({ where: { workspaceId, NOT: { source: "shop", sourceRef: { startsWith: "product:" } } }, orderBy: { updatedAt: "desc" }, take, select }),
    longest.length
      ? db.knowledgeArticle.findMany({
          where: { workspaceId, source: "shop", sourceRef: { startsWith: "product:" }, OR: longest.map((w) => ({ title: { contains: w, mode: "insensitive" as const } })) },
          orderBy: { updatedAt: "desc" },
          take: 200,
          select,
        })
      : [],
  ]);
  return [...own, ...products];
}
