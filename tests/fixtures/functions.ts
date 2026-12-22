export async function echo(value: unknown) {
  console.log('fixture output');
  return value;
}

export function fail() {
  throw new Error('fixture failure');
}

export function hang() {
  return new Promise(() => setInterval(() => {}, 1000));
}
