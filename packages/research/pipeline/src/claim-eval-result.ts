export function unavailableClaimEvaluation() {
  return {
    ok: false as const,
    confidence_score: null,
    confidence_label: "uncertain",
    reasoning: "决策模型不可用，使用手动置信度",
  };
}

export function unavailableEvidenceAssessment() {
  return {
    ok: false as const,
    quality_score: null,
    reliability: "uncertain",
    reasoning: "决策模型不可用——回退手动评估",
  };
}
