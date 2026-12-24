/**
 * An in-memory Prisma client built from the real schema (Prisma.dmmf), so tests
 * can check what ends up saved instead of which queries ran. It enforces what
 * the database would: required columns, column lengths, unsigned numbers,
 * unique keys (P2002) and foreign keys (P2003), and it throws on any query
 * feature it doesn't know rather than guessing.
 *
 * Transactions run one after another and roll back on an error. That says
 * nothing about real locking: races are covered by database.test.ts.
 */
import { Prisma } from "@prisma/client";

type Row = Record<string, any>;
type Field = (typeof Prisma.dmmf.datamodel.models)[number]["fields"][number] & Record<string, any>;

interface Model {
  name: string;
  fields: Map<string, Field>;
  scalars: Field[];
  /** Every unique key as a list of columns, the primary key first. */
  uniques: string[][];
}

const MODELS = new Map<string, Model>();
for (const m of Prisma.dmmf.datamodel.models as any[]) {
  const uniques: string[][] = [];
  const id = m.fields.find((f: Field) => f.isId);
  if (id) uniques.push([id.name]);
  if (m.primaryKey) uniques.push([...m.primaryKey.fields]);
  for (const f of m.fields) if (f.isUnique) uniques.push([f.name]);
  uniques.push(...m.uniqueFields.map((u: string[]) => [...u]));
  MODELS.set(m.name, {
    name: m.name,
    fields: new Map(m.fields.map((f: Field) => [f.name, f])),
    scalars: m.fields.filter((f: Field) => f.kind !== "object"),
    uniques,
  });
}

/** The database has no foreign keys on this table; see its migration. */
const WITHOUT_FOREIGN_KEYS = new Set(["RaidInvites"]);

export class FakePrismaError extends Error {
  constructor(readonly code: string, message: string, readonly meta: object = {}) {
    super(`${code}: ${message}`);
  }
}

const same = (a: any, b: any) =>
  a instanceof Date && b instanceof Date ? a.getTime() === b.getTime() : (a ?? null) === (b ?? null);
const order = (v: any) => (v instanceof Date ? v.getTime() : v);
const clone = (row: Row): Row =>
  Object.fromEntries(Object.entries(row).map(([k, v]) => [k, v instanceof Date ? new Date(v) : v]));
const isPlain = (v: any) => v !== null && typeof v === "object" && !(v instanceof Date) && !Array.isArray(v);

export function createFakePrisma(seed: Record<string, Row[]> = {}) {
  const tables: Record<string, Row[]> = {};
  const counters: Record<string, number> = {};
  for (const name of MODELS.keys()) {
    tables[name] = [];
    counters[name] = 0;
  }
  const hooks: { key: string; run: (args: any) => unknown }[] = [];
  const rawHandlers: { pattern: RegExp; run: (values: any[], sql: string) => any }[] = [];

  // --- columns ---------------------------------------------------------------

  function store(field: Field, value: any): any {
    if (value === null || value === undefined) {
      if (field.isRequired) throw new FakePrismaError("P2011", `${field.name} must not be null`);
      return null;
    }
    const [native, args] = (field.nativeType ?? []) as [string?, string[]?];
    switch (field.type) {
      case "Int":
        if (!Number.isInteger(value)) throw new TypeError(`${field.name}: expected Int, got ${JSON.stringify(value)}`);
        if (native?.startsWith("Unsigned") && value < 0) throw new FakePrismaError("P2020", `${field.name} is unsigned, got ${value}`);
        return value;
      case "String":
        if (typeof value !== "string") throw new TypeError(`${field.name}: expected String, got ${JSON.stringify(value)}`);
        if (native === "VarChar" && [...value].length > Number(args![0])) {
          throw new FakePrismaError("P2000", `${field.name} is longer than ${args![0]} characters`);
        }
        return value;
      case "Boolean":
        if (typeof value !== "boolean") throw new TypeError(`${field.name}: expected Boolean, got ${JSON.stringify(value)}`);
        return value;
      case "DateTime": {
        const date = new Date(value);
        if (Number.isNaN(date.getTime())) throw new TypeError(`${field.name}: invalid date`);
        if (native === "Date") return new Date(date.toISOString().slice(0, 10));
        // MySQL rounds to whole seconds for DATETIME(0) / TIMESTAMP(0).
        return args?.[0] === "0" ? new Date(Math.round(date.getTime() / 1000) * 1000) : date;
      }
      default:
        return value;
    }
  }

  function defaultOf(model: Model, field: Field): any {
    const def = field.default as any;
    if (field.isUpdatedAt) return new Date();
    if (def === undefined) return undefined;
    if (!isPlain(def)) return def;
    if (def.name === "autoincrement") return ++counters[model.name];
    if (def.name === "now") return new Date();
    throw new Error(`fakePrisma: default ${def.name} is not supported`);
  }

  // --- relations ---------------------------------------------------------------

  /** Rows on the other side of a relation field. */
  function related(field: Field, row: Row): Row[] {
    const other = MODELS.get(field.type)!;
    if (field.relationFromFields!.length > 0) {
      const pairs = field.relationFromFields!.map((from: string, i: number) => [from, field.relationToFields![i]]);
      if (pairs.some(([from]) => row[from] === null)) return [];
      return tables[other.name].filter((r) => pairs.every(([from, to]) => same(r[to], row[from])));
    }
    const back = [...other.fields.values()].find((f) => f.relationName === field.relationName && f.relationFromFields!.length > 0)!;
    return tables[other.name].filter((r) =>
      back.relationFromFields!.every((from: string, i: number) => r[from] !== null && same(r[from], row[back.relationToFields![i]]))
    );
  }

  function checkParents(model: Model, row: Row) {
    if (WITHOUT_FOREIGN_KEYS.has(model.name)) return;
    for (const field of model.fields.values()) {
      if (field.kind !== "object" || field.relationFromFields!.length === 0) continue;
      if (field.relationFromFields!.some((f: string) => row[f] === null)) continue;
      if (related(field, row).length === 0) {
        throw new FakePrismaError("P2003", `${model.name}.${field.relationFromFields} has no matching ${field.type} row`);
      }
    }
  }

  function removeRow(model: Model, row: Row) {
    for (const child of MODELS.values()) {
      if (WITHOUT_FOREIGN_KEYS.has(child.name)) continue;
      for (const field of child.fields.values()) {
        if (field.kind !== "object" || field.type !== model.name || field.relationFromFields!.length === 0) continue;
        const children = tables[child.name].filter((r) =>
          field.relationFromFields!.every((from: string, i: number) => r[from] !== null && same(r[from], row[field.relationToFields![i]]))
        );
        if (children.length === 0) continue;
        if (field.relationOnDelete !== "Cascade") {
          throw new FakePrismaError("P2003", `${model.name} row is still used by ${child.name}`);
        }
        for (const c of children) removeRow(child, c);
      }
    }
    tables[model.name].splice(tables[model.name].indexOf(row), 1);
  }

  // --- where ---------------------------------------------------------------

  function matchScalar(name: string, value: any, filter: any): boolean {
    if (!isPlain(filter)) return same(value, filter);
    return Object.entries(filter).every(([op, arg]: [string, any]) => {
      if (arg === undefined) return true;
      switch (op) {
        case "equals": return same(value, arg);
        case "not": return isPlain(arg) ? !matchScalar(name, value, arg) : arg === null ? value !== null : value !== null && !same(value, arg);
        case "in": return value !== null && arg.some((a: any) => same(value, a));
        case "notIn": return value !== null && !arg.some((a: any) => same(value, a));
        case "gt": return value !== null && order(value) > order(arg);
        case "gte": return value !== null && order(value) >= order(arg);
        case "lt": return value !== null && order(value) < order(arg);
        case "lte": return value !== null && order(value) <= order(arg);
        // The database's collation ignores case.
        case "contains": return value !== null && value.toLowerCase().includes(arg.toLowerCase());
        case "startsWith": return value !== null && value.toLowerCase().startsWith(arg.toLowerCase());
        default: throw new Error(`fakePrisma: filter ${name}.${op} is not supported`);
      }
    });
  }

  function matches(model: Model, row: Row, where: Row = {}): boolean {
    return Object.entries(where).every(([key, filter]) => {
      if (filter === undefined) return true;
      const all = Array.isArray(filter) ? filter : [filter];
      if (key === "AND") return all.every((w) => matches(model, row, w));
      if (key === "OR") return all.some((w) => matches(model, row, w));
      if (key === "NOT") return !all.some((w) => matches(model, row, w));
      const field = model.fields.get(key);
      if (field?.kind === "object") {
        const rows = related(field, row);
        const target = MODELS.get(field.type)!;
        if (!field.isList) {
          if (filter === null) return rows.length === 0;
          return rows.length > 0 && matches(target, rows[0], filter.is ?? filter);
        }
        return Object.entries(filter).every(([op, w]: [string, any]) => {
          if (op === "some") return rows.some((r) => matches(target, r, w));
          if (op === "none") return !rows.some((r) => matches(target, r, w));
          if (op === "every") return rows.every((r) => matches(target, r, w));
          throw new Error(`fakePrisma: relation filter ${op} is not supported`);
        });
      }
      if (field) return matchScalar(key, row[key], filter);
      // A composite key such as RaidId_MemberId.
      const unique = model.uniques.find((u) => u.length > 1 && u.join("_") === key);
      if (!unique) throw new Error(`fakePrisma: ${model.name} has no field ${key}`);
      return unique.every((f) => same(row[f], filter[f]));
    });
  }

  function find(model: Model, args: any = {}): Row[] {
    for (const key of Object.keys(args)) {
      if (!["where", "include", "select", "orderBy", "take", "skip"].includes(key)) throw new Error(`fakePrisma: ${key} is not supported`);
    }
    let rows = tables[model.name].filter((r) => matches(model, r, args.where));
    const orders = [args.orderBy ?? []].flat().flatMap((o: any) => Object.entries(o)) as [string, any][];
    if (orders.length > 0) {
      for (const [name] of orders) if (model.fields.get(name)?.kind !== "scalar") throw new Error(`fakePrisma: cannot order by ${name}`);
      rows = [...rows].sort((a, b) => {
        for (const [name, dir] of orders) {
          const [x, y] = [order(a[name]), order(b[name])];
          if (x === y) continue;
          // MySQL sorts NULL first when ascending.
          const cmp = x === null ? -1 : y === null ? 1 : x < y ? -1 : 1;
          return dir === "desc" ? -cmp : cmp;
        }
        return 0;
      });
    }
    const from = args.skip ?? 0;
    return args.take === undefined ? rows.slice(from) : rows.slice(from, from + args.take);
  }

  function project(model: Model, row: Row, args: any = {}): Row {
    const chosen = args.select ?? args.include;
    const out: Row = args.select ? {} : clone(Object.fromEntries(model.scalars.map((f) => [f.name, row[f.name]])));
    for (const [name, spec] of Object.entries(chosen ?? {}) as [string, any][]) {
      if (!spec) continue;
      if (name === "_count") {
        const lists = spec === true ? [...model.fields.values()].filter((f) => f.isList).map((f) => [f.name, true]) : Object.entries(spec.select);
        out._count = Object.fromEntries(
          lists.map(([list, w]: any) => {
            const field = model.fields.get(list)!;
            return [list, related(field, row).filter((r) => matches(MODELS.get(field.type)!, r, w.where)).length];
          })
        );
        continue;
      }
      const field = model.fields.get(name);
      if (!field) throw new Error(`fakePrisma: ${model.name} has no field ${name}`);
      if (field.kind !== "object") {
        out[name] = clone({ v: row[name] }).v;
        continue;
      }
      const target = MODELS.get(field.type)!;
      const sub = spec === true ? {} : spec;
      const pool = related(field, row);
      const saved = tables[target.name];
      let rows: Row[];
      try {
        // find() over just the related rows.
        tables[target.name] = pool;
        rows = find(target, { where: sub.where, orderBy: sub.orderBy, take: sub.take, skip: sub.skip });
      } finally {
        tables[target.name] = saved;
      }
      const projected = rows.map((r) => project(target, r, sub));
      out[name] = field.isList ? projected : projected[0] ?? null;
    }
    return out;
  }

  // --- writes ---------------------------------------------------------------

  function checkUnique(model: Model, row: Row) {
    for (const unique of model.uniques) {
      if (unique.some((f) => row[f] === null)) continue;
      if (tables[model.name].some((r) => r !== row && unique.every((f) => same(r[f], row[f])))) {
        throw new FakePrismaError("P2002", `duplicate ${model.name}(${unique})`, { target: unique });
      }
    }
  }

  function insert(model: Model, data: Row): Row {
    for (const key of Object.keys(data)) {
      if (model.fields.get(key)?.kind !== "scalar") throw new Error(`fakePrisma: create ${model.name}.${key} is not supported`);
    }
    const row: Row = {};
    for (const field of model.scalars) {
      const value = data[field.name] === undefined ? defaultOf(model, field) : data[field.name];
      if (value === undefined && field.isRequired) throw new FakePrismaError("P2012", `${model.name}.${field.name} is missing`);
      row[field.name] = store(field, value);
      if ((field.default as any)?.name === "autoincrement") counters[model.name] = Math.max(counters[model.name], row[field.name]);
    }
    checkUnique(model, row);
    checkParents(model, row);
    tables[model.name].push(row);
    return row;
  }

  function change(model: Model, row: Row, data: Row) {
    const next = { ...row };
    for (const [name, value] of Object.entries(data)) {
      if (value === undefined) continue;
      const field = model.fields.get(name);
      if (field?.kind !== "scalar") throw new Error(`fakePrisma: update ${model.name}.${name} is not supported`);
      let result = value;
      if (isPlain(value) && field.type !== "Json") {
        const [[op, amount]] = Object.entries(value) as [string, any][];
        if (op === "increment") result = row[name] === null ? null : row[name] + amount;
        else if (op === "decrement") result = row[name] === null ? null : row[name] - amount;
        else if (op === "set") result = amount;
        else throw new Error(`fakePrisma: update operation ${op} is not supported`);
      }
      next[name] = store(field, result);
    }
    for (const field of model.scalars) if (field.isUpdatedAt && data[field.name] === undefined) next[field.name] = store(field, new Date());
    const before = { ...row };
    Object.assign(row, next);
    try {
      checkUnique(model, row);
      checkParents(model, row);
    } catch (err) {
      Object.assign(row, before);
      throw err;
    }
  }

  const missing = (model: Model) => new FakePrismaError("P2025", `no ${model.name} record was found`);

  const OPERATIONS: Record<string, (model: Model, args: any) => any> = {
    findMany: (m, a) => find(m, a).map((r) => project(m, r, a)),
    findFirst: (m, a) => find(m, { ...a, take: 1 }).map((r) => project(m, r, a))[0] ?? null,
    findUnique(m, a) {
      requireUnique(m, a.where);
      return OPERATIONS.findFirst(m, a);
    },
    findUniqueOrThrow(m, a) {
      const row = OPERATIONS.findUnique(m, a);
      if (!row) throw missing(m);
      return row;
    },
    findFirstOrThrow(m, a) {
      const row = OPERATIONS.findFirst(m, a);
      if (!row) throw missing(m);
      return row;
    },
    count: (m, a) => find(m, a).length,
    create: (m, a) => project(m, insert(m, a.data), a),
    createMany(m, a) {
      const before = [...tables[m.name]];
      let count = 0;
      try {
        for (const data of [a.data].flat()) {
          try {
            insert(m, data);
            count++;
          } catch (err: any) {
            if (!(a.skipDuplicates && err.code === "P2002")) throw err;
          }
        }
      } catch (err) {
        tables[m.name].splice(0, Infinity, ...before);
        throw err;
      }
      return { count };
    },
    update(m, a) {
      requireUnique(m, a.where);
      const [row] = find(m, { where: a.where });
      if (!row) throw missing(m);
      change(m, row, a.data);
      return project(m, row, a);
    },
    updateMany(m, a) {
      const rows = find(m, { where: a.where });
      for (const row of rows) change(m, row, a.data);
      return { count: rows.length };
    },
    upsert(m, a) {
      requireUnique(m, a.where);
      const [row] = find(m, { where: a.where });
      if (!row) return project(m, insert(m, a.create), a);
      change(m, row, a.update);
      return project(m, row, a);
    },
    delete(m, a) {
      requireUnique(m, a.where);
      const [row] = find(m, { where: a.where });
      if (!row) throw missing(m);
      const out = project(m, row, a);
      removeRow(m, row);
      return out;
    },
    deleteMany(m, a) {
      const rows = find(m, { where: a?.where });
      for (const row of rows) removeRow(m, row);
      return { count: rows.length };
    },
    aggregate(m, a) {
      const rows = find(m, { where: a.where });
      const out: Row = {};
      for (const [fn, spec] of Object.entries(a) as [string, any][]) {
        if (fn === "where") continue;
        if (fn === "_count") {
          out._count = spec === true ? rows.length : Object.fromEntries(Object.keys(spec).map((f) => [f, rows.filter((r) => r[f] !== null).length]));
          continue;
        }
        out[fn] = Object.fromEntries(
          Object.keys(spec).map((f) => {
            const values = rows.map((r) => r[f]).filter((v) => v !== null);
            if (values.length === 0) return [f, null];
            if (fn === "_sum") return [f, values.reduce((x, y) => x + y, 0)];
            if (fn === "_max") return [f, values.reduce((x, y) => (order(x) > order(y) ? x : y))];
            if (fn === "_min") return [f, values.reduce((x, y) => (order(x) < order(y) ? x : y))];
            throw new Error(`fakePrisma: aggregate ${fn} is not supported`);
          })
        );
      }
      return out;
    },
  };

  function requireUnique(model: Model, where: Row) {
    const ok = model.uniques.some((u) =>
      u.length === 1 ? where[u[0]] !== undefined && where[u[0]] !== null : where[u.join("_")] !== undefined
    );
    if (!ok) throw new Error(`fakePrisma: ${model.name} needs a unique key in where, got ${JSON.stringify(where)}`);
  }

  // --- the client ---------------------------------------------------------------

  /** Like a PrismaPromise: nothing runs until it is awaited. */
  function lazy<T>(run: () => Promise<T>) {
    let started: Promise<T> | undefined;
    const start = () => (started ??= run());
    return {
      then: (ok?: any, fail?: any) => start().then(ok, fail),
      catch: (fail: any) => start().catch(fail),
      finally: (fn: any) => start().finally(fn),
      [Symbol.toStringTag]: "PrismaPromise",
    };
  }

  const client: any = {};
  for (const model of MODELS.values()) {
    const name = model.name[0].toLowerCase() + model.name.slice(1);
    client[name] = Object.fromEntries(
      Object.entries(OPERATIONS).map(([op, run]) => [
        op,
        (args: any) =>
          lazy(async () => {
            await null;
            const index = hooks.findIndex((h) => h.key === `${name}.${op}` || h.key === `${name}.*`);
            if (index >= 0) await hooks.splice(index, 1)[0].run(args);
            return run(model, args);
          }),
      ])
    );
  }

  let lock: Promise<unknown> = Promise.resolve();
  client.$transaction = (work: any) => {
    const run = async () => {
      const saved = Object.fromEntries(Object.entries(tables).map(([name, rows]) => [name, rows.map(clone)]));
      try {
        if (typeof work === "function") return await work(client);
        const results = [];
        for (const step of work) results.push(await step);
        return results;
      } catch (err) {
        for (const [name, rows] of Object.entries(saved)) tables[name].splice(0, Infinity, ...rows);
        throw err;
      }
    };
    const result = lock.then(run);
    lock = result.catch(() => {});
    return result;
  };

  const runRaw = (sql: string, values: any[]) =>
    lazy(async () => {
      const text = sql.replace(/\s+/g, " ").trim();
      const handler = rawHandlers.find((h) => h.pattern.test(text));
      if (!handler) throw new Error(`fakePrisma: no handler for raw SQL: ${text}`);
      return handler.run(values, text);
    });
  client.$queryRaw = client.$executeRaw = (strings: TemplateStringsArray, ...values: any[]) => runRaw(strings.join("?"), values);
  client.$queryRawUnsafe = client.$executeRawUnsafe = (sql: string, ...values: any[]) => runRaw(sql, values);

  rawHandlers.push(
    {
      pattern: /FROM RaidAttendees WHERE RaidId = \? AND MemberId = \? FOR UPDATE/,
      run: ([raidId, memberId]) => tables.RaidAttendees.filter((r) => r.RaidId === raidId && r.MemberId === memberId).map(clone),
    },
    {
      pattern: /FROM Members WHERE ID = \? FOR UPDATE/,
      run: ([id]) => tables.Members.filter((r) => r.ID === id).map((r) => ({ ID: r.ID })),
    }
  );

  for (const [name, rows] of Object.entries(seed)) for (const row of rows) insert(MODELS.get(name)!, row);

  return {
    client,
    tables,
    /** Adds rows directly, with the same checks as a create. */
    add(name: string, ...rows: Row[]): Row {
      return rows.map((row) => insert(MODELS.get(name)!, row))[0];
    },
    /**
     * Runs `run` once, right before the next matching operation such as
     * "raids.updateMany": to slip in a competing change, or to throw.
     */
    before(key: string, run: (args: any) => unknown) {
      hooks.push({ key, run });
    },
    onRaw(pattern: RegExp, run: (values: any[], sql: string) => any) {
      rawHandlers.unshift({ pattern, run });
    },
  };
}

export type FakeDb = ReturnType<typeof createFakePrisma>;
