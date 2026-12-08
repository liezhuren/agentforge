/**
 * 狗粮测试：拿真实项目跑一遍，看结论对不对。
 *
 * 夹具能证明「逻辑对」，只有真项目能证明「有用」——
 * 真实项目的脚本、输出格式、失败形态都比夹具脏得多。
 */
import { verifyBuild } from '../src/anchors/a4-build.ts';
import { verifyTests } from '../src/anchors/a5-tests.ts';

const targets = process.argv.slice(2);
if (targets.length === 0) {
  console.error('用法: node test/dogfood.ts <项目目录> [...]');
  process.exit(2);
}

for (const dir of targets) {
  console.log(`\n${'═'.repeat(70)}`);
  console.log(`项目: ${dir}`);
  console.log('═'.repeat(70));

  const b = await verifyBuild({ root: dir, timeoutMs: 180_000 });
  console.log(`\n[build] ${b.status} · ${b.durationMs}ms · ${b.reason}`);
  for (const f of b.findings.slice(0, 6)) {
    console.log(`   - [${f.severity}] ${f.code}${f.file ? ` ${f.file}:${f.line ?? '?'}` : ''}`);
    console.log(`     ${f.message.split('\n')[0].slice(0, 140)}`);
  }
  if (b.status === 'skipped') console.log(`   跳过原因: ${b.skippedBecause?.slice(0, 200)}`);

  const t = await verifyTests({ root: dir, timeoutMs: 180_000 });
  console.log(`\n[tests] ${t.status} · ${t.durationMs}ms · ${t.reason}`);
  for (const f of t.findings.slice(0, 6)) {
    console.log(`   - [${f.severity}] ${f.code}`);
    console.log(`     ${f.message.split('\n')[0].slice(0, 140)}`);
  }
  if (t.status === 'skipped') console.log(`   跳过原因: ${t.skippedBecause?.slice(0, 200)}`);
}
