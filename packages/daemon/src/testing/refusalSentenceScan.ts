// Test support for refusalSentenceValues.structure.test.ts (#wg-ax:#81): reads a
// daemon source file and finds every value that reaches the text of an answer
// the CLI prints (`error`, `suggestedNextAction`) without a fold.
//
// It starts at the places an answer's text is written (ROOTS below) and walks
// the expression down to its leaves: through templates, `a ? b : c`, `a + b`,
// `a ?? b`, a local `const`, a function of the same file (every `return` of
// it), an object a function returns, and the usual list shapes (`.map(…)`,
// `.filter(…)`, `.join(", ")`). A leaf is safe when it is a literal, a number,
// a SCREAMING_CASE constant that is imported (one this file declares is read
// like any `const`), a count of a list or a text, an answer's HTTP status, or
// a call of a fold imported from the shared package. Anything else is
// reported: a parameter, a field, a method's result.
import { createRequire } from "node:module";

const ts = createRequire(import.meta.url)("typescript") as typeof import("typescript");
type Node = import("typescript").Node;
type Expression = import("typescript").Expression;
type SourceFile = import("typescript").SourceFile;
type FunctionLike = import("typescript").FunctionLikeDeclaration;

/**
 * What a fold returns holds no line break: the shared one-line fold, its form for a whole object or list, and the
 * quoting one. A call is a fold only when the name is imported from the shared package as one of these (under any
 * local name, `workerOneLine as one`): a local `const one = (v) => v`, or another function imported as `one`, is not.
 */
export const REFUSAL_FOLDS: ReadonlySet<string> = new Set(["workerOneLine", "workerOneLineValues", "foldAgentOneLineText", "quoteAgentOneLineText"]);
/** Where the folds come from. */
const FOLD_MODULE = "@botiverse/raft-shared";

export interface RefusalScanOptions {
  /** A file whose every exported function builds text an answer may carry: each one's result is read, whoever calls it. */
  textFile: boolean;
  /**
   * Modules (as the file imports them) whose functions fold what they are given, because they are text files checked
   * whole: a call of one is safe whatever its arguments. Any other imported function is taken as a builder of Raft's
   * own text around its arguments, so each argument is read as if it stood in the sentence.
   */
  foldingModules: ReadonlySet<string>;
}

export interface RawRefusalValue {
  line: number;
  /** The expression's source text, on one line. */
  expression: string;
  /** Where the walk started: `error`, an argument of `refused(…)`, the result of `workerEndedText`. */
  root: string;
  /** The expression's place in the file's text. */
  start: number;
  end: number;
}

const CONSTANT = /^[A-Z][A-Z0-9_]*$/;
/** An HTTP status is a number on an answer: `res.status`, `response.status`, `upstream.status`. On any other object it is whatever the object holds. */
const STATUS_OWNERS = /^(res|response|upstream)$/;
/** How many: a number on a list, a set, a map, a string or a buffer. Trusted when what it is read from is one by its shape or its declared type. */
const COUNT_FIELDS = /^(length|size|byteLength)$/;
/** A declared type that is a collection or a text: `string`, `readonly X[]`, `Set<…>`, `Map<…>`, `Buffer`, `Array<…>`. */
const COUNTED_TYPE = /^(string|Buffer|Uint8Array|(readonly\s+)?[^|&]*\[\]|(Readonly)?(Array|Set|Map)<.*>)(\s*\|\s*(null|undefined))*$/s;
/** Methods whose result is a list or a string, whatever they are called on. */
const COUNTED_METHODS = new Set(["filter", "map", "flatMap", "slice", "split", "concat", "keys", "values", "entries", "trim", "toString", "join", "list"]);
/** String methods that add nothing of their own: the result is safe when what they are called on is. */
const STRING_PASS = new Set(["trim", "trimStart", "trimEnd", "toLowerCase", "toUpperCase", "slice", "substring", "padStart", "padEnd", "normalize"]);
/** List methods that keep or drop elements, never add one. */
const LIST_PASS = new Set(["filter", "slice", "sort", "toSorted", "reverse", "toReversed"]);
/** An answer's text fields. */
const TEXT_FIELDS = /^(error|suggestedNextAction|suggested_next_action|refused)$/;
/** `message` is an answer's text where an answer has no `error` (the CLI prints it): an object with `message` and a `code` or a `status`, and no `error`. */
const MESSAGE_SIBLINGS = /^(code|errorCode|status)$/;
/** Calls whose arguments are an answer's text: the Worker API's refusal, a delegate row's, the scope check's. */
const TEXT_CALLEES = /^(refused|refusalResponse)$/;
/** Classes whose `super(…)` is an answer's text. */
const TEXT_CLASSES = /^WorkerStart(Refused|Failed)$/;

export function rawRefusalValues(text: string, file: string, options: RefusalScanOptions): RawRefusalValue[] {
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
  const found = new Map<Node, RawRefusalValue>();
  const lineOf = (node: Node) => source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1;

  // ---- What the file declares and imports.
  const functions = new Map<string, FunctionLike>();
  const importedFrom = new Map<string, string>();
  /** A local name that is one of the shared folds. */
  const folds = new Set<string>();
  /** The module's own `const NAME = …`. */
  const moduleConsts = new Map<string, Expression>();
  for (const statement of source.statements) {
    if (ts.isFunctionDeclaration(statement) && statement.name && statement.body) functions.set(statement.name.text, statement);
    if (ts.isVariableStatement(statement)) {
      for (const declaration of statement.declarationList.declarations) {
        if (ts.isIdentifier(declaration.name) && declaration.initializer && (ts.isArrowFunction(declaration.initializer) || ts.isFunctionExpression(declaration.initializer))) {
          functions.set(declaration.name.text, declaration.initializer);
        } else if (ts.isIdentifier(declaration.name) && declaration.initializer && statement.declarationList.flags & ts.NodeFlags.Const) {
          moduleConsts.set(declaration.name.text, declaration.initializer);
        }
      }
    }
    if (ts.isImportDeclaration(statement) && ts.isStringLiteral(statement.moduleSpecifier) && statement.importClause?.namedBindings && ts.isNamedImports(statement.importClause.namedBindings)) {
      for (const element of statement.importClause.namedBindings.elements) {
        importedFrom.set(element.name.text, statement.moduleSpecifier.text);
        if (statement.moduleSpecifier.text === FOLD_MODULE && REFUSAL_FOLDS.has((element.propertyName ?? element.name).text)) folds.add(element.name.text);
      }
    }
  }

  let root = "";
  const leaf = (node: Node): void => {
    if (!found.has(node)) found.set(node, { line: lineOf(node), expression: node.getText(source).replace(/\s+/g, " "), root, start: node.getStart(source), end: node.getEnd() });
  };

  /** The nearest `const name = …` (or a `let` that is never assigned again is not looked for: a `let` is a leaf) around `from`. */
  const localConst = (name: string, from: Node): Expression | undefined => {
    for (let scope: Node | undefined = from.parent; scope; scope = scope.parent) {
      const statements = ts.isBlock(scope) || ts.isSourceFile(scope) || ts.isCaseClause(scope) || ts.isDefaultClause(scope) ? scope.statements : undefined;
      if (!statements) continue;
      for (const statement of statements) {
        if (!ts.isVariableStatement(statement) || !(statement.declarationList.flags & ts.NodeFlags.Const)) continue;
        for (const declaration of statement.declarationList.declarations) {
          if (ts.isIdentifier(declaration.name) && declaration.name.text === name && declaration.initializer) return declaration.initializer;
        }
      }
    }
    return undefined;
  };

  /** The block (or the file) that declares `const name`. */
  const scopeOfConst = (name: string, from: Node): Node | undefined => {
    for (let scope: Node | undefined = from.parent; scope; scope = scope.parent) {
      const statements = ts.isBlock(scope) || ts.isSourceFile(scope) || ts.isCaseClause(scope) || ts.isDefaultClause(scope) ? scope.statements : undefined;
      if (statements?.some((statement) => ts.isVariableStatement(statement) && statement.declarationList.declarations.some((declaration) => ts.isIdentifier(declaration.name) && declaration.name.text === name))) return scope;
    }
    return undefined;
  };

  /** A function a block declares as `const name = (…) => …`. */
  const localFunction = (name: string, from: Node): FunctionLike | undefined => {
    const declared = localConst(name, from);
    return declared && (ts.isArrowFunction(declared) || ts.isFunctionExpression(declared)) ? declared : undefined;
  };

  /** Which argument of a text callee is the sentence: the one its declaration names `text`, `error` or `refusal` (a delegate row's `refused(code, error, holder)`), else the first. */
  const sentenceArgument = (name: string, from: Node): number => {
    const declared = functions.get(name) ?? localFunction(name, from);
    const index = declared?.parameters.findIndex((parameter) => ts.isIdentifier(parameter.name) && /^(text|error|refusal)$/.test(parameter.name.text)) ?? -1;
    return index < 0 ? 0 : index;
  };

  const walking = new Set<Node>();
  const functionsRead = new Set<Node>();

  /** A fold, as this file imports it: not a name a block or a parameter declares over it. */
  const isFold = (name: Node): boolean => {
    if (!ts.isIdentifier(name) || !folds.has(name.text)) return false;
    if (localConst(name.text, name) !== undefined && !ts.isSourceFile(scopeOfConst(name.text, name)!)) return false;
    return !ts.findAncestor(name, (each) => ts.isFunctionLike(each) && each.parameters.some((parameter) => ts.isIdentifier(parameter.name) && parameter.name.text === name.getText(source)));
  };

  /** The declared type of a name: a parameter's, or a local `const`'s annotation. */
  const declaredType = (name: string, from: Node): string | undefined => {
    for (let scope: Node | undefined = from.parent; scope; scope = scope.parent) {
      if (ts.isFunctionLike(scope)) {
        const parameter = scope.parameters.find((each) => ts.isIdentifier(each.name) && each.name.text === name);
        if (parameter) return parameter.type?.getText(source);
      }
      const statements = ts.isBlock(scope) || ts.isSourceFile(scope) ? scope.statements : undefined;
      for (const statement of statements ?? []) {
        if (!ts.isVariableStatement(statement)) continue;
        for (const declaration of statement.declarationList.declarations) {
          if (ts.isIdentifier(declaration.name) && declaration.name.text === name) return declaration.type?.getText(source);
        }
      }
    }
    return undefined;
  };

  /** Whether `.length` / `.size` of this is a number by what it is: a list, a set, a map or a text by its shape or its declared type. */
  const isCounted = (node: Expression, depth = 0): boolean => {
    if (depth > 6) return false;
    if (ts.isParenthesizedExpression(node) || ts.isAsExpression(node) || ts.isNonNullExpression(node)) return isCounted(node.expression, depth + 1);
    if (ts.isArrayLiteralExpression(node) || ts.isStringLiteral(node) || ts.isTemplateExpression(node) || ts.isNoSubstitutionTemplateLiteral(node)) return true;
    if (ts.isNewExpression(node)) return /^(Set|Map|Array)$/.test(node.expression.getText(source));
    if (ts.isConditionalExpression(node)) return isCounted(node.whenTrue, depth + 1) && isCounted(node.whenFalse, depth + 1);
    if (ts.isBinaryExpression(node) && (node.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken || node.operatorToken.kind === ts.SyntaxKind.BarBarToken)) return isCounted(node.left, depth + 1) && isCounted(node.right, depth + 1);
    if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression)) return COUNTED_METHODS.has(node.expression.name.text) || node.expression.getText(source) === "Buffer.from";
    if (ts.isIdentifier(node)) {
      const type = declaredType(node.text, node);
      if (type !== undefined) return COUNTED_TYPE.test(type.trim());
      const declared = localConst(node.text, node) ?? moduleConsts.get(node.text);
      return declared !== undefined && isCounted(declared, depth + 1);
    }
    return false;
  };

  /** Every `return` of a function (not of a function inside it), and a concise arrow's body. */
  const readFunction = (fn: FunctionLike): void => {
    if (functionsRead.has(fn)) return;
    functionsRead.add(fn);
    if (!fn.body) return;
    if (!ts.isBlock(fn.body)) return read(fn.body);
    const visit = (node: Node): void => {
      if (ts.isFunctionLike(node)) return;
      if (ts.isReturnStatement(node) && node.expression) read(node.expression);
      ts.forEachChild(node, visit);
    };
    ts.forEachChild(fn.body, visit);
  };

  /** A list whose elements stand in the text (joined, or one picked). */
  const readList = (node: Expression): void => {
    if (ts.isParenthesizedExpression(node) || ts.isAsExpression(node) || ts.isNonNullExpression(node)) return readList(node.expression);
    if (ts.isArrayLiteralExpression(node)) {
      for (const element of node.elements) ts.isSpreadElement(element) ? readList(element.expression) : read(element);
      return;
    }
    if (node.kind === ts.SyntaxKind.NullKeyword) return;
    if (ts.isConditionalExpression(node)) { readList(node.whenTrue); readList(node.whenFalse); return; }
    if (ts.isIdentifier(node)) {
      const declared = localConst(node.text, node);
      if (declared && !walking.has(declared)) {
        walking.add(declared);
        readList(declared);
        // What is pushed onto it later stands in the text too.
        const owner = ts.findAncestor(declared, (each) => ts.isFunctionLike(each)) ?? source;
        const pushes = (each: Node): void => {
          if (ts.isCallExpression(each) && ts.isPropertyAccessExpression(each.expression) && each.expression.name.text === "push"
            && ts.isIdentifier(each.expression.expression) && each.expression.expression.text === node.text) {
            for (const argument of each.arguments) ts.isSpreadElement(argument) ? readList(argument.expression) : read(argument);
          }
          ts.forEachChild(each, pushes);
        };
        pushes(owner);
        walking.delete(declared);
        return;
      }
      if (declared) return;
      return leaf(node);
    }
    if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression)) {
      const method = node.expression.name.text;
      if (LIST_PASS.has(method)) return readList(node.expression.expression);
      if (method === "map" && node.arguments.length >= 1) {
        const mapper = node.arguments[0]!;
        // What the mapper returns is the element: what it is mapped over is not read.
        if (isFold(mapper)) return;
        if (ts.isIdentifier(mapper) && functions.has(mapper.text)) return readFunction(functions.get(mapper.text)!);
        if (ts.isArrowFunction(mapper) || ts.isFunctionExpression(mapper)) return readFunction(mapper);
      }
    }
    if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && functions.has(node.expression.text)) return readFunction(functions.get(node.expression.text)!);
    leaf(node);
  };

  /** An expression whose value stands in the text. */
  const read = (node: Expression): void => {
    if (ts.isParenthesizedExpression(node) || ts.isAsExpression(node) || ts.isNonNullExpression(node) || ts.isSatisfiesExpression(node)) return read(node.expression);
    if (ts.isStringLiteral(node) || ts.isNumericLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) return;
    if (node.kind === ts.SyntaxKind.NullKeyword || node.kind === ts.SyntaxKind.TrueKeyword || node.kind === ts.SyntaxKind.FalseKeyword) return;
    if (ts.isTemplateExpression(node)) { for (const span of node.templateSpans) read(span.expression); return; }
    if (ts.isConditionalExpression(node)) { read(node.whenTrue); read(node.whenFalse); return; }
    if (ts.isPrefixUnaryExpression(node) || ts.isTypeOfExpression(node)) return;
    if (ts.isBinaryExpression(node)) {
      const operator = node.operatorToken.kind;
      if (operator === ts.SyntaxKind.QuestionQuestionToken || operator === ts.SyntaxKind.BarBarToken || operator === ts.SyntaxKind.PlusToken) { read(node.left); read(node.right); return; }
      if (operator === ts.SyntaxKind.AmpersandAmpersandToken) return read(node.right);
      // Arithmetic and comparisons give a number or a boolean.
      return;
    }
    if (ts.isObjectLiteralExpression(node)) {
      for (const property of node.properties) {
        if (ts.isPropertyAssignment(property)) read(property.initializer);
        else if (ts.isShorthandPropertyAssignment(property)) read(property.name);
        else if (ts.isSpreadAssignment(property)) read(property.expression);
        else leaf(property);
      }
      return;
    }
    if (ts.isArrayLiteralExpression(node)) return readList(node);
    if (ts.isIdentifier(node)) {
      if (node.text === "undefined") return;
      // A SCREAMING_CASE name is Raft's own constant when it is imported; one this file declares is read like any `const`
      // (`const TARGET = req.body.target` is not a constant of Raft's), and one nothing declares is a leaf.
      if (CONSTANT.test(node.text) && importedFrom.has(node.text) && localConst(node.text, node) === undefined) return;
      const declared = localConst(node.text, node);
      if (declared) {
        if (walking.has(declared)) return;
        walking.add(declared);
        read(declared);
        walking.delete(declared);
        return;
      }
      return leaf(node);
    }
    if (ts.isPropertyAccessExpression(node)) {
      if (node.name.text === "status" && ts.isIdentifier(node.expression) && STATUS_OWNERS.test(node.expression.text)) return;
      if (COUNT_FIELDS.test(node.name.text) && isCounted(node.expression)) return;
      // A field of one of Raft's constants: of an imported one as it is; of one this file declares, whatever its initializer holds.
      if (ts.isIdentifier(node.expression) && CONSTANT.test(node.expression.text)) {
        if (importedFrom.has(node.expression.text)) return;
        const declared = moduleConsts.get(node.expression.text);
        if (declared && !walking.has(declared)) { walking.add(declared); read(declared); walking.delete(declared); return; }
      }
      return leaf(node);
    }
    if (ts.isElementAccessExpression(node)) {
      // One element of a list: safe when the list's elements are.
      if (ts.isNumericLiteral(node.argumentExpression)) return readList(node.expression);
      return leaf(node);
    }
    if (ts.isCallExpression(node)) {
      const callee = node.expression;
      if (ts.isIdentifier(callee)) {
        if (isFold(callee)) return;
        if (callee.text === "Number") return;
        const local = functions.get(callee.text) ?? localFunction(callee.text, node);
        if (local) return readFunction(local);
        const module = importedFrom.get(callee.text);
        if (module !== undefined) {
          if (options.foldingModules.has(module)) return;
          // An imported builder: Raft's own text around what it is given.
          for (const argument of node.arguments) ts.isSpreadElement(argument) ? leaf(argument) : read(argument);
          return;
        }
        return leaf(node);
      }
      if (ts.isPropertyAccessExpression(callee)) {
        const method = callee.name.text;
        const on = callee.expression;
        if (ts.isIdentifier(on) && on.text === "Math") return;
        if (method === "toISOString" || method === "toFixed" || (method === "toString" && node.arguments.length === 1 && ts.isNumericLiteral(node.arguments[0]!))) return;
        if (method === "join") { readList(on); for (const argument of node.arguments) read(argument as Expression); return; }
        if (method === "at") return readList(on);
        if (STRING_PASS.has(method)) return read(on);
      }
      return leaf(node);
    }
    leaf(node);
  };

  const start = (name: string, node: Expression): void => {
    root = `${name}, line ${lineOf(node)}`;
    read(node);
  };

  /** `message` of an object that is an answer without `error`. */
  const isAnswerMessage = (node: Node): boolean => {
    const name = ts.isPropertyAssignment(node) || ts.isShorthandPropertyAssignment(node) ? node.name.getText(source) : "";
    if (name !== "message" || !ts.isObjectLiteralExpression(node.parent)) return false;
    const names = node.parent.properties.map((each) => each.name?.getText(source) ?? "");
    return !names.includes("error") && names.some((each) => MESSAGE_SIBLINGS.test(each));
  };

  const visit = (node: Node): void => {
    if (ts.isPropertyAssignment(node) && isAnswerMessage(node)) {
      start("`message` of an answer without `error`", node.initializer);
    } else if (ts.isShorthandPropertyAssignment(node) && isAnswerMessage(node)) {
      start("`message` of an answer without `error`", node.name);
    } else if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.EqualsToken
      && (ts.isPropertyAccessExpression(node.left) ? TEXT_FIELDS.test(node.left.name.text) : ts.isElementAccessExpression(node.left) && ts.isStringLiteral(node.left.argumentExpression) && TEXT_FIELDS.test(node.left.argumentExpression.text))) {
      // `body.error = …`, `body["error"] = …`: an answer's text set after the object was made.
      start(`\`${node.left.getText(source).replace(/\s+/g, " ")} = …\``, node.right);
    } else if (ts.isPropertyAssignment(node) && TEXT_FIELDS.test(node.name.getText(source))) {
      start(`\`${node.name.getText(source)}\``, node.initializer);
    } else if (ts.isShorthandPropertyAssignment(node) && TEXT_FIELDS.test(node.name.text)) {
      start(`\`${node.name.text}\``, node.name);
    } else if (ts.isPropertyAssignment(node) && node.name.getText(source) === "text" && ts.isObjectLiteralExpression(node.parent)
      && node.parent.properties.some((each) => ts.isPropertyAssignment(each) && each.name.getText(source) === "kind" && ts.isStringLiteral(each.initializer) && each.initializer.text === "refuse")) {
      start("the `text` of a refused scope decision", node.initializer);
    } else if (ts.isPropertyAssignment(node) && node.name.getText(source) === "text" && ts.isObjectLiteralExpression(node.parent)
      && node.parent.properties.some((each) => ts.isPropertyAssignment(each) && each.name.getText(source) === "ok" && each.initializer.kind === ts.SyntaxKind.FalseKeyword)) {
      start("the `text` of a refused check (`{ ok: false, text }`)", node.initializer);
    } else if (ts.isPropertyAssignment(node) && node.name.getText(source) === "text" && ts.isObjectLiteralExpression(node.parent) && ts.isNewExpression(node.parent.parent)
      && TEXT_CLASSES.test(node.parent.parent.expression.getText(source))) {
      start(`the \`text\` of ${node.parent.parent.expression.getText(source)}`, node.initializer);
    } else if ((ts.isCallExpression(node) || ts.isNewExpression(node)) && node.arguments) {
      const callee = node.expression.getText(source);
      if (TEXT_CALLEES.test(callee)) {
        const argument = node.arguments[sentenceArgument(callee, node)];
        if (argument && !ts.isSpreadElement(argument)) start(`the sentence given to ${callee}(…)`, argument);
      }
      if (node.expression.kind === ts.SyntaxKind.SuperKeyword) {
        const owner = ts.findAncestor(node, ts.isClassDeclaration);
        // The message is the first argument; the second is the error's options.
        const message = node.arguments[0];
        if (owner?.name && TEXT_CLASSES.test(owner.name.text) && message && !ts.isSpreadElement(message)) start(`the message of ${owner.name.text}`, message);
      }
    } else if (options.textFile && ts.isFunctionDeclaration(node) && node.name && node.modifiers?.some((modifier) => modifier.kind === ts.SyntaxKind.ExportKeyword)) {
      root = `the result of ${node.name.text}, line ${lineOf(node)}`;
      functionsRead.delete(node);
      readFunction(node);
    } else if (options.textFile && ts.isVariableStatement(node) && ts.isSourceFile(node.parent) && node.modifiers?.some((modifier) => modifier.kind === ts.SyntaxKind.ExportKeyword)) {
      // `export const fooText = (o) => …`, and an exported text that is no function (`export const NOTE = \`…${x}\``).
      for (const declaration of node.declarationList.declarations) {
        if (!ts.isIdentifier(declaration.name) || !declaration.initializer) continue;
        root = `the result of ${declaration.name.text}, line ${lineOf(declaration)}`;
        if (ts.isArrowFunction(declaration.initializer) || ts.isFunctionExpression(declaration.initializer)) {
          functionsRead.delete(declaration.initializer);
          readFunction(declaration.initializer);
        } else read(declaration.initializer);
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return [...found.values()].sort((a, b) => a.line - b.line);
}
