/**
 * 故意留一个类型错误。
 *
 * `const n: number = name` 是 TS2322。
 * 注意它在**运行时是合法的** —— 类型标注会被剥离，代码照常跑。
 * 也就是说：只看服务能不能起来，是发现不了这个错的。
 */
export function greet(name: string): string {
  const n: number = name;
  return `Hello, ${n}!`;
}
