import type { FeatureQuery, QueryBuilder, QueryInput } from "./types";

interface Term {
  readonly text: string;
  /** Free-form text that may contain operators, so it is grouped when combined with other terms. */
  readonly raw: boolean;
}

const NEEDS_QUOTES = /["\s:()\\]/;
const UNSAFE_BARE_TOKEN = /[\s"()]/;

function isQueryBuilder(value: unknown): value is QueryBuilder {
  if (typeof value !== "object" || value === null) return false;
  const candidate = value as Partial<Record<keyof QueryBuilder, unknown>>;
  return typeof candidate.clone === "function" && typeof candidate.andRaw === "function";
}

/** Quotes a value when it contains whitespace, `:`, parentheses, quotes or backslashes. */
function quote(value: string): string {
  if (!NEEDS_QUOTES.test(value)) return value;
  return `"${value.replace(/[\\"]/g, "\\$&")}"`;
}

function requireValue(value: string, label: string): string {
  if (value.trim() === "") throw new TypeError(`${label} must not be empty`);
  return value;
}

function requireBareToken(value: string, label: string): string {
  if (value === "" || UNSAFE_BARE_TOKEN.test(value)) {
    throw new TypeError(
      `${label} must be non-empty and contain no whitespace, quotes or parentheses`,
    );
  }
  return value;
}

function createBuilder(initial: readonly Term[]): QueryBuilder {
  const terms: Term[] = [...initial];

  const add = (text: string, raw: boolean): QueryBuilder => {
    const trimmed = text.trim();
    if (trimmed !== "") terms.push({ text: trimmed, raw });
    return api;
  };

  const api: QueryBuilder = {
    baseline(status) {
      return add(`baseline_status:${status}`, false);
    },
    range(start, end) {
      const from = requireBareToken(start, "range start");
      const to = requireBareToken(end, "range end");
      return add(`baseline_date:${from}..${to}`, false);
    },
    id(id) {
      return add(`id:${quote(requireValue(id, "id"))}`, false);
    },
    group(group) {
      return add(`group:${quote(requireValue(group, "group"))}`, false);
    },
    snapshot(s) {
      return add(`snapshot:${quote(requireValue(s, "snapshot"))}`, false);
    },
    custom(text) {
      return add(text, true);
    },
    andRaw(term) {
      return add(term, true);
    },
    toString() {
      const combined = terms.length > 1;
      return terms
        .map((term) =>
          combined && term.raw && /\s/.test(term.text) ? `(${term.text})` : term.text,
        )
        .join(" AND ");
    },
    clone() {
      return createBuilder(terms);
    },
  };

  return api;
}

function applyFeatureQuery(builder: QueryBuilder, query: FeatureQuery): QueryBuilder {
  if (query.baselineStatus) builder.baseline(query.baselineStatus);
  if (query.baselineDateRange) {
    builder.range(query.baselineDateRange.start, query.baselineDateRange.end);
  }
  if (query.featureId) builder.id(query.featureId);
  if (query.group) builder.group(query.group);
  if (query.snapshot) builder.snapshot(query.snapshot);
  if (query.customQuery) builder.custom(query.customQuery);
  return builder;
}

/**
 * Creates a query builder, optionally seeded from a string, a {@link FeatureQuery}
 * or another builder. The input is copied; later changes to a seed builder do not
 * affect the result.
 *
 * Terms are joined with `AND`. Raw text that contains whitespace is wrapped in
 * parentheses when combined with other terms, so `OR` inside it keeps its meaning.
 *
 * @throws {TypeError} When `id`, `group` or `snapshot` is blank, or a range bound is empty
 * or contains whitespace, quotes or parentheses.
 */
export function q(initial?: QueryInput): QueryBuilder {
  const builder = createBuilder([]);
  if (initial === undefined) return builder;
  if (typeof initial === "string") return builder.custom(initial);
  if (isQueryBuilder(initial)) return builder.custom(initial.toString());
  return applyFeatureQuery(builder, initial);
}

/** Renders any {@link QueryInput} to the value of the `q` search parameter. */
export function normalizeQuery(input?: QueryInput): string {
  return q(input).toString();
}
