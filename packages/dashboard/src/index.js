const DASHBOARD_VERSION = "1.0";

function countBy(items, key) {
  return items.reduce((counts, item) => {
    const value = item?.[key] || "unknown";
    counts[value] = (counts[value] || 0) + 1;
    return counts;
  }, {});
}

function createDashboardSnapshot(input = {}) {
  const runs = Array.isArray(input.runs) ? input.runs : [];
  const resources = Array.isArray(input.resources) ? input.resources : [];
  const candidates = Array.isArray(input.candidates) ? input.candidates : [];
  return {
    schemaVersion: DASHBOARD_VERSION,
    generatedAt: input.generatedAt || new Date().toISOString(),
    readOnly: true,
    runs: { total: runs.length, byState: countBy(runs, "state"), latest: runs.slice(-10) },
    resources: { total: resources.length, byState: countBy(resources, "state"), active: resources.filter((item) => item?.state === "active").length },
    evolution: { totalCandidates: candidates.length, byStatus: countBy(candidates, "status") },
  };
}

function renderDashboard(snapshot) {
  const data = snapshot || createDashboardSnapshot();
  return [
    "# loopforge dashboard",
    "",
    `Generated: ${data.generatedAt}`,
    `Runs: ${data.runs.total}`,
    `Active resources: ${data.resources.active}`,
    `Evolution candidates: ${data.evolution.totalCandidates}`,
    "",
    "This projection is read-only; use the CLI or MCP tools for mutations.",
    "",
  ].join("\n");
}

module.exports = { DASHBOARD_VERSION, createDashboardSnapshot, renderDashboard };
