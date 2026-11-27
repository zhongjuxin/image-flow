export function createReviewCircuitBreaker(limit, onTrip) {
  let consecutiveFailures = 0;
  let tripped = false;
  return {
    record(outcomes) {
      const fresh = outcomes.filter((outcome) => outcome && typeof outcome.verdict === 'string');
      if (tripped || limit === 0 || !fresh.length) return;
      consecutiveFailures = fresh.some((outcome) => outcome.verdict === 'technical_failure') ? consecutiveFailures + 1 : 0;
      if (consecutiveFailures >= limit) {
        tripped = true;
        onTrip(consecutiveFailures);
      }
    }
  };
}
