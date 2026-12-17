// Running SQL against a site's database. MySQL, MariaDB and PostgreSQL go
// through `lerd db:shell`, which knows the site's service and credentials;
// SQLite is a file db:shell refuses, so PHP's PDO in the site's container opens it.
//
// A connection is {sitePath, instance, service, database, engine}. An empty
// service is the one db:shell resolves itself and withEngine probes.
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawnSync } = require('node:child_process');
const { parseMysql, parseCsv, sqliteFile, parseEnv, splitCommandTag, splitRowCount, splitBatch, quoteLiteral } = require('./parse');
const { buildPage } = require('./sql');
const { structureSql, mapColumns, mapIndexes, mapForeignKeys } = require('./structure');

const LERD = process.env.LERD_BIN || 'lerd';
const MAX_OUTPUT = 64 * 1024 * 1024;

function run(conn, args, input) {
  const r = spawnSync(LERD, args, { cwd: conn.sitePath, input, encoding: 'utf8', maxBuffer: MAX_OUTPUT });
  if (r.error) throw r.error;
  return r;
}

// The = form keeps a name that starts with a dash from reading as a flag.
const shellArgs = (conn) => ['db:shell', ...(conn.service ? [`--service=${conn.service}`] : []), ...(conn.database ? [`--database=${conn.database}`] : [])];

// The mysql client in lerd's containers talks latin1 unless told otherwise,
// which turns accented text into bytes that are not UTF-8 on the way out and
// stores mangled text on the way in.
function session(conn, script) {
  return run(conn, shellArgs(conn), conn.engine === 'mysql' ? `SET NAMES utf8mb4;\n${script}` : script);
}

// The client's own message, without lerd's progress lines, the password
// warning mysql always prints and lerd's closing exit status line.
function clientError(stderr) {
  const lines = stderr.split('\n').map((l) => l.replace(/^\s*✗\s*/, '').trim())
    .filter((l) => l && !/Using a password on the command line/.test(l) && !/^exit status \d+$/.test(l) && !/^Starting .*\.\.\.$/.test(l));
  return lines.join('\n') || 'the database client failed';
}

function withEngine(conn) {
  if (conn.engine) return conn;
  const r = run(conn, shellArgs(conn), 'SELECT version();\n');
  if (r.status === 0) return { ...conn, engine: /PostgreSQL/.test(r.stdout) ? 'postgres' : 'mysql' };
  if (/uses SQLite/.test(r.stderr)) return { ...conn, engine: 'sqlite' };
  throw new Error(clientError(r.stderr));
}

// A write also reports how many rows it touched: MySQL through a ROW_COUNT()
// sent after it, psql through the command tag it prints once QUIET is off.
// The statement goes on its own line, so a closing -- comment ends there.
function shell(conn, sql, { write = false } = {}) {
  if (conn.engine === 'mysql') {
    const r = session(conn, write ? `${sql}\n;\nSELECT ROW_COUNT();\n` : `${sql}\n;\n`);
    if (r.status !== 0) throw new Error(clientError(r.stderr));
    if (!write) return parseMysql(r.stdout);
    const { body, affected } = splitRowCount(r.stdout);
    return { ...parseMysql(body), affected };
  }
  const marker = 'NULL-' + crypto.randomBytes(8).toString('hex');
  const setup = ['\\set QUIET on', '\\set ON_ERROR_STOP on', '\\pset format csv', `\\pset null ${marker}`];
  const script = [...setup, ...(write ? ['\\set QUIET off'] : []), sql, ';', ''].join('\n');
  const r = session(conn, script);
  if (r.status !== 0) throw new Error(clientError(r.stderr));
  if (!write) return parseCsv(r.stdout, marker);
  const { body, affected } = splitCommandTag(r.stdout);
  return { ...parseCsv(body, marker), affected };
}

// One PDO call inside the site's PHP container, answering columns and rows as
// JSON. Values that are not valid UTF-8, such as blobs, come back substituted.
const SQLITE_PHP = `
$pdo = new PDO('sqlite:' . $argv[1], null, null, [PDO::ATTR_ERRMODE => PDO::ERRMODE_EXCEPTION]);
$st = $pdo->query($argv[2]);
$cols = [];
for ($i = 0; $i < $st->columnCount(); $i++) $cols[] = $st->getColumnMeta($i)['name'];
$rows = $st->fetchAll(PDO::FETCH_NUM);
echo json_encode(['columns' => $cols, 'rows' => $rows, 'affected' => $st->rowCount()], JSON_INVALID_UTF8_SUBSTITUTE);
`;

// Statements applied together inside the site's PHP container: all of them,
// or none when one fails.
const SQLITE_TX_PHP = `
$pdo = new PDO('sqlite:' . $argv[1], null, null, [PDO::ATTR_ERRMODE => PDO::ERRMODE_EXCEPTION]);
$pdo->beginTransaction();
try {
  foreach (json_decode($argv[2], true) as $sql) $pdo->exec($sql);
  $pdo->commit();
} catch (Throwable $e) {
  $pdo->rollBack();
  fwrite(STDERR, $e->getMessage());
  exit(1);
}
`;

// Several reads in one PDO connection, answering a list of results.
const SQLITE_BATCH_PHP = `
$pdo = new PDO('sqlite:' . $argv[1], null, null, [PDO::ATTR_ERRMODE => PDO::ERRMODE_EXCEPTION]);
$out = [];
foreach (json_decode($argv[2], true) as $sql) {
  $st = $pdo->query($sql);
  $cols = [];
  for ($i = 0; $i < $st->columnCount(); $i++) $cols[] = $st->getColumnMeta($i)['name'];
  $out[] = ['columns' => $cols, 'rows' => $st->fetchAll(PDO::FETCH_NUM)];
}
echo json_encode($out, JSON_INVALID_UTF8_SUBSTITUTE);
`;

function sqlitePath(conn) {
  if (conn.instance) {
    if (!conn.instance.database) throw new Error(`lerd names no SQLite file for instance ${conn.instance.name}`);
    return sqliteFile(conn.sitePath, { DB_DATABASE: conn.instance.database });
  }
  let env = {};
  try {
    env = parseEnv(fs.readFileSync(path.join(conn.sitePath, '.env'), 'utf8'));
  } catch {}
  return sqliteFile(conn.sitePath, env);
}

function sqlite(conn, sql, { write = false } = {}) {
  const file = sqlitePath(conn);
  if (!fs.existsSync(file)) throw new Error(`the SQLite file ${file} does not exist`);
  const r = run(conn, ['php', '-r', SQLITE_PHP, file, sql]);
  if (r.status !== 0) throw new Error((r.stdout + r.stderr).replace(/^PHP /gm, '').trim() || 'php failed');
  const out = JSON.parse(r.stdout);
  const rows = out.rows.map((row) => row.map((v) => (v === null ? null : String(v))));
  return write ? { columns: out.columns, rows, affected: out.affected } : { columns: out.columns, rows };
}

// Runs statements in one transaction. The mysql client and psql stop at the
// first error and close the session, and the database then rolls back what
// the transaction had done.
function applyAll(conn, statements) {
  if (conn.engine === 'sqlite') {
    const file = sqlitePath(conn);
    const r = run(conn, ['php', '-r', SQLITE_TX_PHP, file, JSON.stringify(statements)]);
    if (r.status !== 0) throw new Error((r.stderr || r.stdout).replace(/^PHP /gm, '').trim() || 'php failed');
    return;
  }
  const body = [conn.engine === 'mysql' ? 'START TRANSACTION;' : 'BEGIN;', ...statements, 'COMMIT;', ''].join('\n');
  const script = conn.engine === 'mysql' ? body : ['\\set QUIET on', '\\set ON_ERROR_STOP on', body].join('\n');
  const r = session(conn, script);
  if (r.status !== 0) throw new Error(clientError(r.stderr));
}

// Reads run together in one session, since starting one costs about as much
// as the queries themselves. Answers one {columns, rows} per statement.
function batch(conn, sqls) {
  const strings = (rows) => rows.map((row) => row.map((v) => (v === null ? null : String(v))));
  if (conn.engine === 'sqlite') {
    const r = run(conn, ['php', '-r', SQLITE_BATCH_PHP, sqlitePath(conn), JSON.stringify(sqls)]);
    if (r.status !== 0) throw new Error((r.stdout + r.stderr).replace(/^PHP /gm, '').trim() || 'php failed');
    return JSON.parse(r.stdout).map((res) => ({ columns: res.columns, rows: strings(res.rows) }));
  }
  // Lower case, since PostgreSQL folds the unquoted alias in the header row.
  const marker = 'b' + crypto.randomBytes(8).toString('hex');
  const end = `SELECT ${quoteLiteral(conn.engine, marker)} AS ${marker};`;
  const body = sqls.map((sql) => `${sql}\n;\n${end}`).join('\n');
  if (conn.engine === 'mysql') {
    const r = session(conn, body + '\n');
    if (r.status !== 0) throw new Error(clientError(r.stderr));
    return splitBatch(r.stdout, marker, sqls.length).map(parseMysql);
  }
  const nulls = 'NULL-' + crypto.randomBytes(8).toString('hex');
  const script = ['\\set QUIET on', '\\set ON_ERROR_STOP on', '\\pset format csv', `\\pset null ${nulls}`, body, ''].join('\n');
  const r = session(conn, script);
  if (r.status !== 0) throw new Error(clientError(r.stderr));
  return splitBatch(r.stdout, marker, sqls.length).map((out) => parseCsv(out, nulls));
}

function query(conn, sql, opts) {
  return conn.engine === 'sqlite' ? sqlite(conn, sql, opts) : shell(conn, sql, opts);
}

// The name to show for the connection: the picked database, or for the site's
// default the one db:shell opened, or the SQLite file.
function databaseName(conn) {
  if (conn.database) return conn.database;
  if (conn.engine === 'sqlite') return path.basename(sqlitePath(conn));
  const sql = conn.engine === 'postgres' ? 'SELECT current_database();' : 'SELECT DATABASE();';
  return query(conn, sql).rows[0]?.[0] ?? null;
}

const TABLES_SQL = {
  mysql: "SELECT TABLE_NAME, TABLE_TYPE FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE() ORDER BY TABLE_NAME;",
  postgres: "SELECT table_schema, table_name, table_type FROM information_schema.tables WHERE table_schema NOT IN ('pg_catalog', 'information_schema') ORDER BY table_schema <> 'public', table_schema, table_name;",
  sqlite: "SELECT name, type FROM sqlite_master WHERE type IN ('table', 'view') AND name NOT LIKE 'sqlite_%' ORDER BY name",
};

const toTables = (engine, rows) => (engine === 'postgres'
  ? rows.map(([schema, name, type]) => ({ schema, name, view: /VIEW/i.test(type) }))
  : rows.map(([name, type]) => ({ schema: '', name, view: /VIEW/i.test(type) })));

function tables(conn) {
  const { rows } = query(conn, TABLES_SQL[conn.engine]);
  // db:shell still connects when the .env names no database, and MySQL then
  // lists nothing, which would read as an empty database.
  if (conn.engine === 'mysql' && !rows.length && databaseName(conn) == null) {
    throw new Error("this site's .env names no database, so there is nothing to browse");
  }
  return toTables(conn.engine, rows);
}

// The named table and its columns in one session. The name only reaches the
// SQL as a literal here, and the table is refused unless the list holds it.
function openTable(conn, name, schema = '') {
  const sql = structureSql(conn.engine, { schema, name });
  const [list, cols] = batch(conn, [TABLES_SQL[conn.engine], sql.columns]);
  const table = toTables(conn.engine, list.rows).find((t) => t.name === name && t.schema === schema);
  if (!table) throw new Error(`no table ${name} in this database`);
  return { table, columns: mapColumns(conn.engine, cols.rows) };
}

function structure(conn, table, columns) {
  const sql = structureSql(conn.engine, table);
  const [indexes, foreignKeys] = batch(conn, [sql.indexes, sql.foreignKeys]);
  return { columns, indexes: mapIndexes(conn.engine, indexes.rows), foreignKeys: mapForeignKeys(conn.engine, foreignKeys.rows) };
}

// One page of a table, sorted and filtered, with its row count. The table
// and columns come from openTable(), never from the request as typed.
function page(conn, table, columns, { limit, offset, sort, filter }) {
  const { sql, countSql } = buildPage({ engine: conn.engine, table, columns, sort, filter, limit, offset });
  const [result, count] = batch(conn, [sql, countSql]);
  // mysql prints nothing at all for an empty result, header included.
  if (!result.columns.length) result.columns = columns.map((c) => c.name);
  return { ...result, total: Number(count.rows[0][0]), keys: columns.filter((c) => c.key).map((c) => c.name) };
}

module.exports = { withEngine, databaseName, query, tables, openTable, page, structure, applyAll };
