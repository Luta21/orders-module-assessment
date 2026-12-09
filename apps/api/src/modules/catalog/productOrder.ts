// The one order in which product rows are taken (design section 6, "Lock order"). Every place that
// locks or updates several product rows (reserving stock, and later releasing it on expiry and
// restocking on refund) sorts its lines with this comparator, so two carts that share products always
// meet them in the same sequence and cannot wait on each other in a circle.
//
// It compares UTF-16 code units, which is what `Array.prototype.sort` does with strings by default.
// It is not `localeCompare`, whose result depends on the runtime's locale, and it is not an SQL
// `ORDER BY`, whose result depends on the database's collation: the only requirement is that every
// caller agrees, so the rule is the one that cannot vary between machines.
export function compareProductIds(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}
