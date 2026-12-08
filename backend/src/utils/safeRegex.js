const MAX_REGEX_LENGTH = 128;

// Rejects catastrophic backtracking structures: nested quantifiers, backreferences, and inline group flags
const UNSAFE_REGEX_INDICATORS = [
  /\([^)]*[+*][^)]*\)[+*{]/, // Quantified group containing a quantifier, e.g. (a+)+ or (\w*)*
  /\([^)]*\|[^)]*\)[+*{]/, // Quantified alternation group, e.g. (a|aa)+
  /\\[1-9]/, // Backreferences
  /\(\?[<=!]/, // Lookbehind / lookahead assertions
];

/**
 * Validates a user-supplied regex pattern against length limits and common ReDoS constructs,
 * compiling a case-insensitive RegExp only when safe.
 */
export function compileSafeRegex(pattern) {
  if (typeof pattern !== "string") {
    return { valid: false, regex: null, error: "Regex pattern must be a string." };
  }

  const trimmed = pattern.trim();
  if (!trimmed) {
    return { valid: false, regex: null, error: "Regex pattern cannot be empty." };
  }

  if (trimmed.length > MAX_REGEX_LENGTH) {
    return {
      valid: false,
      regex: null,
      error: `Regex pattern exceeds maximum allowed length of ${MAX_REGEX_LENGTH} characters.`,
    };
  }

  for (const unsafe of UNSAFE_REGEX_INDICATORS) {
    if (unsafe.test(trimmed)) {
      return {
        valid: false,
        regex: null,
        error: "Regex pattern contains potentially exponential backtracking or unsupported assertions.",
      };
    }
  }

  try {
    const regex = new RegExp(trimmed, "i");
    return { valid: true, regex, error: null };
  } catch (err) {
    return {
      valid: false,
      regex: null,
      error: `Invalid regex syntax: ${err.message}`,
    };
  }
}

export const SAFE_REGEX_MAX_LENGTH = MAX_REGEX_LENGTH;
