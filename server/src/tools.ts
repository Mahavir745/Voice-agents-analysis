/**
 * The single fake tool used by the tool-calling test cases. Deterministic, no network, no real
 * data: the point is to check whether each provider calls it correctly and uses the result.
 */
export const TOOL_SPEC = {
  name: 'get_weather',
  description: 'Get the current weather for a city.',
  parameters: {
    type: 'object',
    properties: { city: { type: 'string', description: 'City name, for example Mumbai' } },
    required: ['city'],
  },
} as const;

export function runTool(name: string, args: unknown): unknown {
  if (name !== TOOL_SPEC.name) return { error: `unknown tool ${name}` };
  const city = String((args as { city?: unknown } | null)?.city ?? 'unknown');
  return {
    city,
    temperature_c: 31,
    condition: 'partly cloudy',
    humidity_percent: 62,
    rain_chance_percent: 20,
  };
}
