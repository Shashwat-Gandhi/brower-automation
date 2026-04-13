export function buildSeedPlan(goal: string): string[] {
  return [
    `Understand the goal: ${goal}`,
    "Open the right website or search page",
    "Inspect the page and decide the next best action",
    "Ask the user for missing information whenever needed",
    "Keep executing and re-planning until the task is completed",
  ];
}
