import { describe, expect, it } from "vitest";
import { analyzeFiles } from "./engine";
import { languageAdapterForPath } from "./parsers";

/** One function per language, with the number of paths through it. */
const samples: [string, number, string][] = [
  [
    "a.ts",
    7,
    `export function f(a: number) {\n  if (a) return 1;\n  for (const x of [a]) use(x);\n  while (a) use(a);\n  switch (a) { case 1: return 2; case 2: return 3; default: return a ? 1 : 2; }\n}\n`,
  ],
  [
    "a.js",
    6,
    `export function f(a) {\n  if (a) return 1;\n  for (const x of [a]) use(x);\n  while (a) use(a);\n  try { use(a); } catch { use(b); }\n  return a ? 1 : 2;\n}\n`,
  ],
  [
    "a.py",
    7,
    `def f(a):\n    if a:\n        return 1\n    elif a > 2:\n        return 2\n    for x in a:\n        use(x)\n    try:\n        use(a)\n    except ValueError:\n        pass\n    return [x for x in a if x]\n`,
  ],
  [
    "A.java",
    7,
    `class A {\n  int f(int a) {\n    if (a > 1) return 1;\n    for (int x : xs) use(x);\n    switch (a) { case 1: return 1; case 2: return 2; }\n    try { use(a); } catch (Exception e) { use(e); }\n    return a > 1 ? 1 : 2;\n  }\n}\n`,
  ],
  [
    "A.cs",
    7,
    `class A {\n  int f(int a) {\n    if (a > 1) return 1;\n    foreach (var x in xs) use(x);\n    switch (a) { case 1: return 1; case 2: return 2; }\n    try { use(a); } catch (Exception e) { use(e); }\n    return a > 1 ? 1 : 2;\n  }\n}\n`,
  ],
  [
    "a.cpp",
    7,
    `int f(int a) {\n  if (a) return 1;\n  for (auto x : xs) use(x);\n  switch (a) { case 1: return 1; case 2: return 2; }\n  do { use(a); } while (a);\n  return a ? 1 : 2;\n}\n`,
  ],
  [
    "a.c",
    7,
    `int f(int a) {\n  if (a) return 1;\n  for (int i = 0; i < a; i++) use(i);\n  switch (a) { case 1: return 1; case 2: return 2; }\n  do { use(a); } while (a);\n  return a ? 1 : 2;\n}\n`,
  ],
  [
    "a.go",
    5,
    `package a\n\nfunc f(a int) int {\n\tif a > 1 {\n\t\treturn 1\n\t}\n\tfor _, x := range xs {\n\t\tuse(x)\n\t}\n\tswitch a {\n\tcase 1:\n\t\treturn 1\n\tcase 2:\n\t\treturn 2\n\t}\n\treturn 0\n}\n`,
  ],
  [
    "a.rs",
    7,
    `fn f(a: i32) -> i32 {\n    if a > 1 { return 1; }\n    for x in xs { use_it(x); }\n    while a > 2 { use_it(a); }\n    match a { 1 => 1, 2 => 2, _ => 0 }\n}\n`,
  ],
  [
    "a.kt",
    8,
    `fun f(a: Int): Int {\n    if (a > 1) return 1\n    for (x in xs) use(x)\n    while (a > 2) use(a)\n    try { use(a) } catch (e: Exception) { use(e) }\n    return when (a) { 1 -> 1\n 2 -> 2\n else -> 0 }\n}\n`,
  ],
  [
    "a.php",
    8,
    `<?php\nfunction f($a) {\n  if ($a) { return 1; } elseif ($a > 2) { return 2; }\n  foreach ($xs as $x) { use_it($x); }\n  switch ($a) { case 1: return 1; case 2: return 2; }\n  try { use_it($a); } catch (Exception $e) { use_it($e); }\n  return $a ? 1 : 2;\n}\n`,
  ],
  [
    "a.rb",
    8,
    `def f(a)\n  if a > 1\n    return 1\n  elsif a > 2\n    return 2\n  end\n  while a > 3\n    use(a)\n  end\n  case a\n  when 1 then 1\n  when 2 then 2\n  end\n  return 1 if a\n  begin\n    use(a)\n  rescue StandardError\n    use(b)\n  end\nend\n`,
  ],
  [
    "a.lua",
    6,
    `local function f(a)\n  if a > 1 then return 1 elseif a > 2 then return 2 end\n  for _, x in ipairs(a) do use(x) end\n  while a do use(a) end\n  repeat use(a) until a\n  return 0\nend\n`,
  ],
  [
    "a.sh",
    7,
    `f() {\n  if [ "$1" ]; then\n    echo 1\n  elif [ "$2" ]; then\n    echo 2\n  fi\n  for x in 1 2; do echo "$x"; done\n  while true; do echo; done\n  case "$1" in\n    a) echo a ;;\n    b) echo b ;;\n  esac\n}\n`,
  ],
];
describe("unit complexity", () => {
  it.each(samples)(
    "counts the paths through %s: %i",
    async (path, expected, content) => {
      const units = await languageAdapterForPath(path)?.analyze({
        path,
        content,
        changeType: "added",
      });
      const unit = units?.find(({ name }) => /(^|\W)f\b/.test(name));
      expect(unit?.complexity).toBe(expected);
    },
  );

  it("counts a class header without the methods reviewed beside it", async () => {
    const units = await languageAdapterForPath("a.ts")?.analyze({
      path: "a.ts",
      content:
        "export class Cart {\n  total(items: number[]) {\n    if (!items.length) return 0;\n    return items.length;\n  }\n}\n",
      changeType: "added",
    });
    expect(units?.map(({ complexity, kind }) => [kind, complexity])).toEqual([
      ["class", 1],
      ["method", 2],
    ]);
  });

  it("counts the methods of a class that is reviewed as a whole", () => {
    const { units } = analyzeFiles([
      {
        path: "a.ts",
        content:
          "export class Cart {\n  total(items: number[]) {\n    if (!items.length) return 0;\n    return items.length;\n  }\n}\n",
        changeType: "added",
      },
    ]);
    expect(
      units
        .filter(({ kind }) => kind !== "file")
        .map(({ complexity, kind }) => [kind, complexity]),
    ).toEqual([["class", 2]]);
  });
});
