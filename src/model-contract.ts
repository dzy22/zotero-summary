import { z } from "zod";
import { AppError } from "./errors.js";
import type { SnapshotNode, StructuredSummary } from "./types.js";

const plainText = z
  .string()
  .trim()
  .min(1)
  .superRefine((value, context) => {
    if (/<\/?[a-z][^>]*>/i.test(value))
      context.addIssue({ code: "custom", message: "html-not-allowed" });
    if (/^\s*#{1,6}\s/m.test(value))
      context.addIssue({ code: "custom", message: "markdown-heading-not-allowed" });
  });

export const structuredSummarySchema = z.object({
  oneParagraphSummary: plainText,
  mainThemes: z.array(plainText).min(2).max(8),
  childCollectionSummaries: z.array(
    z.object({ collectionKey: z.string().min(1), name: z.string(), summary: plainText }),
  ),
  openQuestions: z.array(plainText).min(1).max(6),
});

export const resultSchema = z.object({
  schemaVersion: z.literal("1.0"),
  jobID: z.string().min(1),
  inputRevision: z.string().startsWith("sha256:"),
  summary: structuredSummarySchema,
  generation: z
    .object({
      model: z.string().trim().default("unknown"),
      generatedAt: z.string().trim().default(""),
    })
    .optional(),
});

export const summaryWriteSchema = z.object({
  schemaVersion: z.literal("1.0"),
  inputRevision: z.string().startsWith("sha256:"),
  summary: structuredSummarySchema,
  generation: z.object({ model: z.string().trim().min(1), generatedAt: z.string().trim().min(1) }),
  source: z
    .object({
      type: z.literal("external-agent").default("external-agent"),
      references: z
        .array(
          z.object({
            type: z.string().min(1),
            key: z.string().min(1),
            version: z.number().int().nonnegative().optional(),
          }),
        )
        .optional(),
      metadata: z.record(z.string(), z.string()).optional(),
    })
    .optional(),
});

export type ModelResult = z.infer<typeof resultSchema>;

function normalizeSummary(
  summary: z.infer<typeof structuredSummarySchema>,
  node: SnapshotNode,
  childNames: ReadonlyMap<string, string>,
): StructuredSummary {
  const expected = new Set(node.childCollectionKeys);
  const actual = summary.childCollectionSummaries;
  if (
    actual.length !== expected.size ||
    actual.some((entry) => !expected.has(entry.collectionKey)) ||
    new Set(actual.map((entry) => entry.collectionKey)).size !== actual.length
  ) {
    throw new AppError(
      "conflict",
      "Child collection summaries must exactly cover current children",
      { expected: [...expected], actual: actual.map((entry) => entry.collectionKey) },
    );
  }
  return {
    oneParagraphSummary: summary.oneParagraphSummary.replace(/\s+/g, " ").trim(),
    mainThemes: summary.mainThemes.map((entry) => entry.replace(/\s+/g, " ").trim()),
    childCollectionSummaries: actual
      .map((entry) => ({
        collectionKey: entry.collectionKey,
        name: childNames.get(entry.collectionKey) ?? entry.name,
        summary: entry.summary.replace(/\s+/g, " ").trim(),
      }))
      .sort((a, b) => a.collectionKey.localeCompare(b.collectionKey)),
    openQuestions: summary.openQuestions.map((entry) => entry.replace(/\s+/g, " ").trim()),
  };
}

export function validateModelResult(
  value: unknown,
  jobID: string,
  node: SnapshotNode,
  childNames: ReadonlyMap<string, string> = new Map(),
): { summary: StructuredSummary; generation: { model: string; generatedAt: string } } {
  const parsed = resultSchema.safeParse(value);
  if (!parsed.success)
    throw new AppError("conflict", "Model result failed schema validation", {
      issues: parsed.error.issues,
    });
  if (parsed.data.jobID !== jobID)
    throw new AppError("conflict", "Model result job ID does not match", {
      expected: jobID,
      actual: parsed.data.jobID,
    });
  if (parsed.data.inputRevision !== node.inputRevision)
    throw new AppError("stale-job", "Model result input revision is stale", {
      expected: node.inputRevision,
      actual: parsed.data.inputRevision,
    });
  return {
    summary: normalizeSummary(parsed.data.summary, node, childNames),
    generation: {
      model: parsed.data.generation?.model || "unknown",
      generatedAt: parsed.data.generation?.generatedAt || new Date().toISOString(),
    },
  };
}

export function validateSummaryWrite(
  value: unknown,
  node: SnapshotNode,
  childNames: ReadonlyMap<string, string>,
) {
  const parsed = summaryWriteSchema.safeParse(value);
  if (!parsed.success)
    throw new AppError("conflict", "Summary write failed schema validation", {
      issues: parsed.error.issues,
    });
  if (parsed.data.inputRevision !== node.inputRevision)
    throw new AppError("stale-job", "Summary write input revision is stale", {
      expected: node.inputRevision,
      actual: parsed.data.inputRevision,
    });
  return {
    inputRevision: parsed.data.inputRevision,
    summary: normalizeSummary(parsed.data.summary, node, childNames),
    generation: {
      model: parsed.data.generation.model,
      generatedAt: parsed.data.generation.generatedAt,
    },
    source: {
      type: "external-agent" as const,
      ...(parsed.data.source?.references
        ? {
            references: parsed.data.source.references.map((reference) => ({
              type: reference.type,
              key: reference.key,
              ...(reference.version !== undefined ? { version: reference.version } : {}),
            })),
          }
        : {}),
      ...(parsed.data.source?.metadata ? { metadata: parsed.data.source.metadata } : {}),
    },
  };
}
