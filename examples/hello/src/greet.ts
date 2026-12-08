/** 唯一一段业务逻辑：尽量小，但足够被测试覆盖。 */
export function greet(name: string): string {
  const trimmed = name.trim();
  if (trimmed === '') return 'Hello, stranger!';
  return `Hello, ${trimmed}!`;
}
