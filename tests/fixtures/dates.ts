export function midnight(date: string) {
  return new Date(`${date}T00:00:00`).toISOString().slice(0, 10);
}

export function noon(date: string) {
  return new Date(`${date}T12:00:00`).toISOString().slice(0, 10);
}

export function utc(date: string) {
  return new Date(`${date}T00:00:00Z`).toISOString().slice(0, 10);
}
