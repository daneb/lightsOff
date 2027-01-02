import type { DriverName } from '../core/config.ts';

/** The text with every path-like or URL-like token removed. */
export const withoutLocations = (text: string): string => text.replace(/\S*[/\\]\S*/g, ' ');

const NAMES: Record<DriverName, RegExp> = {
  'claude-code': /(?<![\w.-])claude(?:[ -]code)?(?![\w-])/i,
  copilot: /(?<![\w.-])copilot(?![\w-])/i,
  mock: /(?<![\w.-])mock(?![\w-])|\bsimulat/i,
  pi: /(?<![\w.-])pi(?![\w-])/i,
};

/** Whether the text names the driver itself, not a path, URL or longer name that contains the word. */
export const namesDriver = (text: string, driver: DriverName): boolean => NAMES[driver].test(withoutLocations(text));
