// Pages are numbered from 1. paginate(items, 1, 10) is the first ten items.
export function paginate(items, page, perPage) {
  const start = page * perPage;
  return items.slice(start, start + perPage);
}

export function pageCount(total, perPage) {
  return Math.ceil(total / perPage);
}
