// visual_progress по ТЗ 4.1
export function calcVisualProgress({ targetAmount, currentAmount, strokesCount }) {
  const target = Number(targetAmount);
  if (targetAmount !== null && targetAmount !== undefined && target > 0) {
    return Math.min(100, Math.max(0, Math.round((Number(currentAmount) / target) * 100)));
  }
  return Math.min(100, Math.round(100 * (1 - Math.exp(-0.08 * strokesCount))));
}
