export function unavailableClaimEvaluation() {
  return {
    ok: false as const,
    confidence_score: null,
    confidence_label: "uncertain",
    reasoning: "决策模型不可用，使用手动置信度",
  };
}
