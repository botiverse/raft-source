import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";

const root = fileURLToPath(new URL("../", import.meta.url));

export function violations(text: string, file: string): string[] {
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
  const tables = new Set(["messages"]);
  const hits: string[] = [];
  for (const statement of source.statements) {
    if (!ts.isImportDeclaration(statement)) continue;
    const names = statement.importClause?.namedBindings;
    if (names && ts.isNamedImports(names)) {
      for (const name of names.elements) {
        if (name.propertyName?.text === "messages") tables.add(name.name.text);
      }
    }
  }
  function inspect(node: ts.Node): void {
    if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression)) {
      const table = node.arguments[0];
      if (table && ((ts.isIdentifier(table) && tables.has(table.text))
        || (ts.isPropertyAccessExpression(table) && table.name.text === "messages"))) {
        const method = node.expression.name.text;
        if (method === "insert") hits.push("insert");
        if (method === "update") {
          const setter = node.parent.parent;
          const fields = ts.isCallExpression(setter) ? setter.arguments[0] : undefined;
          if (!fields || !ts.isObjectLiteralExpression(fields) || fields.properties.some(field =>
            !field.name || ts.isComputedPropertyName(field.name)
            || (ts.isIdentifier(field.name) || ts.isStringLiteral(field.name)) && field.name.text === "content")) {
            hits.push("body update or uninspectable update");
          }
        }
      }
    }
    if (ts.isTaggedTemplateExpression(node) && node.tag.getText(source) === "sql") {
      const sql = node.template.getText(source).replace(/["`]/g, "").replace(/\$\{(?:\w+\.)?messages\}/g, "messages");
      if (/\binsert\s+into\s+(?:public\.)?messages\b/i.test(sql)
        || /\bupdate\s+(?:public\.)?messages\s+(?:as\s+\w+\s+)?set\b[^;]*?\bcontent\s*=/i.test(sql)) hits.push("SQL body write");
    }
    ts.forEachChild(node, inspect);
  }
  inspect(source);
  return hits;
}

export function findBodyWriterViolations(): string[] {
  const rejected: string[] = [];
  for (const file of readdirSync(root, { recursive: true, encoding: "utf8" })) {
    if (!file.endsWith(".ts") || file.startsWith("test/") || /\.(test|spec|testkit)\./.test(file)
      || file === "services/messageBodyWriter.ts") continue;
    const text = readFileSync(path.join(root, file), "utf8");
    if (!/\b(insert|update)\b/i.test(text) || !/messages/i.test(text)) continue;
    for (const reason of violations(text, file)) rejected.push(file + ": " + reason);
  }
  return rejected;
}
