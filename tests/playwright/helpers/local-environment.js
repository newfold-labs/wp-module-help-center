import { spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { closeSync, existsSync, ftruncateSync, mkdtempSync, openSync, readFileSync, realpathSync, rmSync, writeSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { basename, dirname, join, relative, resolve } from 'node:path';
import { setTimeout as pause } from 'node:timers/promises';
import { test, expect } from '@playwright/test';
import { SELECTORS } from './index.js';
import { auditNetwork } from './network.js';

const digest = (data, algorithm = 'sha256') => createHash(algorithm).update(data).digest('hex');
const requireThat = (condition, message) => { if (!condition) throw new Error(message); };
const json = path => JSON.parse(readFileSync(path, 'utf8'));
const files = [
  'bluehost-wordpress-plugin.php', 'bootstrap.php',
  'vendor/newfold-labs/wp-module-help-center/bootstrap.php',
  'vendor/newfold-labs/wp-module-help-center/build/index.js',
];
const sqlString = value => `UNHEX('${Buffer.from(value).toString('hex')}')`;
const stripSlash = url => new URL(url).href.replace(/\/$/, '');
const literal = "[A-Za-z0-9_:/.-]+";

function command(bin, argv, { cwd, input, output, timeout = 20_000 } = {}) {
  const result = spawnSync(bin, argv, {
    cwd, timeout, shell: false, maxBuffer: 8 * 1024 * 1024,
    ...(input !== undefined && typeof input !== 'number' ? { input } : {}),
    stdio: [input === undefined ? 'ignore' : typeof input === 'number' ? input : 'pipe', output ?? 'pipe', 'pipe'],
  });
  if (result.error || result.status !== 0 || result.signal) {
    throw new Error(`${basename(bin)} ${argv[0]} failed (${result.error?.code ?? result.signal ?? result.status})`);
  }
  return result.stdout?.toString('utf8') ?? '';
}

function discover(baseURL) {
  requireThat(!process.env.BASE_URL && !process.env.PLAYGROUND_PLUGIN_DIR && !process.env.PLAYGROUND_AUTO_LOGIN,
    'Help Center local tests require an owned local WordPress environment');
  const url = new URL(baseURL);
  requireThat(url.protocol === 'http:' && ['localhost', '127.0.0.1'].includes(url.hostname) &&
    url.port && !url.search && !url.hash && !url.username && !url.password, 'Expected a loopback WordPress URL');
  const cwd = realpathSync(process.env.PLUGIN_DIR);
  const docker = (...args) => command('docker', args, { cwd, timeout: args[0] === 'stop' ? 35_000 : 20_000 });
  const endpoint = process.env.DOCKER_HOST || docker('context', 'inspect', '--format', '{{.Endpoints.docker.Host}}').trim();
  requireThat(endpoint.startsWith('unix://'), 'Expected a local Docker socket');
  const extra = process.env.HELP_CENTER_TARGET ? json(process.env.HELP_CENTER_TARGET) : null;
  const wrapper = process.env.HELP_CENTER_WP_CLI_BIN;
  let composeFile, root, webService, dbService, packageRoot;
  if (url.pathname === '/') {
    requireThat(!wrapper, 'Root wp-env does not accept a replacement CLI');
    const configFile = join(cwd, '.wp-env.json');
    const baseConfig = json(configFile);
    requireThat(String(baseConfig.port) === url.port, 'Playwright port does not match wp-env config');
    const overridePath = join(cwd, '.wp-env.override.json');
    const override = existsSync(overridePath) ? json(overridePath) : {};
    const sources = override.plugins ?? baseConfig.plugins;
    requireThat(Array.isArray(sources) && sources.length === 1 && typeof sources[0] === 'string',
      'Expected a single locally mounted Bluehost plugin');
    packageRoot = realpathSync(resolve(cwd, sources[0]));
    const hash = digest(configFile, 'md5');
    const home = resolve(process.env.WP_ENV_HOME || join(homedir(), existsSync('/snap') ? 'wp-env' : '.wp-env'));
    const legacy = join(home, hash);
    const cache = existsSync(legacy) ? legacy : join(home, `wp-env-${basename(cwd)}-${hash.slice(0, 8)}`);
    composeFile = realpathSync(join(cache, 'docker-compose.yml'));
    requireThat(dirname(composeFile) === realpathSync(cache), 'Unexpected wp-env Compose path');
    root = '/var/www/html';
    webService = 'wordpress';
    dbService = 'mysql';
  } else {
    requireThat(url.pathname === '/blog/' && extra && wrapper && resolve(wrapper) === wrapper &&
      extra.baseURL === url.href && extra.root === '/var/www/html/blog',
    'Subdirectory tests require a verified Compose descriptor and CLI wrapper');
    composeFile = realpathSync(extra.composeFile);
    packageRoot = realpathSync(extra.packageRoot);
    root = extra.root;
    webService = 'web';
    dbService = 'db';
  }
  const common = ['compose', ...(wrapper ? ['--env-file', join(dirname(composeFile), '.env')] : []), '-f', composeFile];
  const compose = (...args) => docker(...common, ...args);
  const config = JSON.parse(compose('config', '--format', 'json'));
  const inspect = id => JSON.parse(docker('inspect', id))[0];
  const container = service => {
    const id = compose('ps', '-a', '-q', service).trim();
    requireThat(/^[a-f0-9]{12,64}$/.test(id), `Expected one ${service} container`);
    const info = inspect(id);
    const labels = info.Config.Labels;
    requireThat(labels['com.docker.compose.project'] === config.name && labels['com.docker.compose.service'] === service &&
      realpathSync(labels['com.docker.compose.project.config_files']) === composeFile, 'Compose container identity mismatch');
    return info;
  };
  const web = container(webService);
  const cli = container('cli');
  const db = container(dbService);
  const dbBindings = Object.entries(db.HostConfig.PortBindings ?? {}).flatMap(([target, bindings]) =>
    (bindings ?? []).map(binding => ({ target, host: binding.HostIp, port: String(binding.HostPort ?? '') })));
  const dbPorts = config.services[dbService].ports ?? [];
  if (wrapper) {
    requireThat(!dbPorts.length && !dbBindings.length, 'Expected an unpublished /blog DB');
  } else {
    const [published] = dbPorts;
    const [binding] = dbBindings;
    const port = String(published?.published ?? '');
    const dynamic = port === '' || port === '0';
    const assigned = (db.NetworkSettings.Ports?.['3306/tcp'] ?? [])
      .some(current => current.HostPort === binding?.port);
    // Docker can report an automatic Compose port as empty, zero, or already assigned.
    requireThat(dbPorts.length === 1 && dbBindings.length === 1 &&
      published.target === 3306 && published.protocol === 'tcp' && binding.target === '3306/tcp' &&
      (published.host_ip ? binding.host === published.host_ip : ['', '0.0.0.0'].includes(binding.host)) &&
      (dynamic ? ['', '0'].includes(binding.port) || (/^[1-9]\d*$/.test(binding.port) && assigned)
        : /^[1-9]\d*$/.test(port) && binding.port === port),
    'MySQL port binding does not match the verified wp-env Compose service');
  }
  const dbVolume = db.Mounts.find(mount => mount.Destination === '/var/lib/mysql')?.Name;
  const webRoot = web.Mounts.find(mount => mount.Destination === root);
  requireThat(dbVolume && dbVolume.startsWith(`${config.name}_`) && webRoot &&
    cli.Mounts.some(mount => mount.Source === webRoot.Source && mount.Destination === root),
  'WordPress and CLI must share an owned runtime and DB volume');
  if (!wrapper) {
    const cache = dirname(composeFile);
    requireThat(relative(cache, realpathSync(webRoot.Source)).startsWith('WordPress'), 'Unexpected wp-env core mount');
    const pluginMount = `${root}/wp-content/plugins/${basename(packageRoot)}`;
    for (const info of [web, cli]) requireThat(info.Mounts.some(mount =>
      mount.Destination === pluginMount && realpathSync(mount.Source) === packageRoot), 'Unexpected plugin mount');
  } else {
    requireThat(webRoot.Name?.startsWith(`${config.name}_`), 'Blog runtime must be on its owned volume');
  }
  const bindings = web.HostConfig.PortBindings?.['80/tcp'] ?? [];
  requireThat(bindings.length === 1 && bindings[0].HostPort === url.port, 'WordPress published port mismatch');
  const dbClients = docker('ps', '-aq', '--filter', `volume=${dbVolume}`).trim().split(/\s+/);
  requireThat(dbClients.length === 1 && db.Id.startsWith(dbClients[0]), 'Database volume is not exclusive');
  requireThat(Object.keys(db.NetworkSettings.Networks).length === 1 &&
    Object.keys(db.NetworkSettings.Networks).every(name => Object.hasOwn(cli.NetworkSettings.Networks, name)),
  'Database network is not shared with the verified CLI');
  const pluginDir = `${root}/wp-content/plugins/${basename(packageRoot)}`;
  const php = (source, ...args) => docker('exec', cli.Id, 'php', '-n', '-r', source, '--', ...args);
  const fingerprints = files.map(file => {
    const path = `${pluginDir}/${file}`;
    const actual = php('echo realpath($argv[1]), "\\n", hash_file("sha256", $argv[1]);', path);
    const expected = digest(readFileSync(join(packageRoot, file)));
    requireThat(actual === `${path}\n${expected}`, 'Mounted Help Center runtime fingerprint mismatch');
    return expected;
  });
  const core = php(`
    $r=$argv[1]; $f="$r/wp-config.php";
    if (realpath($r)!==$r || realpath($f)!==$f) exit(1);
    foreach (['advanced-cache.php','db.php','object-cache.php','sunrise.php','maintenance.php'] as $drop)
      if (file_exists("$r/wp-content/$drop")) exit(2);
    if (glob("$r/wp-content/mu-plugins/*.php")) exit(3);
    echo file_get_contents($f);
  `, root);
  // Match only the literal values or getenv_docker expressions emitted by wp-env.
  const variables = info => Object.fromEntries(info.Config.Env.map(entry => {
    const equals = entry.indexOf('=');
    return [entry.slice(0, equals), entry.slice(equals + 1)];
  }));
  const cliEnv = variables(cli);
  const webEnv = variables(web);
  const effective = (key, fallback) => {
    if (!key) return fallback;
    requireThat(!Object.hasOwn(cliEnv, `${key}_FILE`) && !Object.hasOwn(webEnv, `${key}_FILE`),
      `Unsupported file override of ${key}`);
    const value = cliEnv[key] ?? fallback;
    requireThat(value === (webEnv[key] ?? fallback), `WordPress and CLI disagree on ${key}`);
    return value;
  };
  const configValue = name => {
    const matches = [...core.matchAll(new RegExp(`^\\s*define\\(\\s*['"]${name}['"]\\s*,\\s*(?:'(${literal})'|getenv_docker\\('(WORDPRESS_\\w+)',\\s*'(${literal})'\\))\\s*\\)\\s*;`, 'gm'))];
    requireThat(matches.length <= 1, `Ambiguous ${name} configuration`);
    return matches[0]?.[1] ?? effective(matches[0]?.[2], matches[0]?.[3]);
  };
  const dbName = configValue('DB_NAME');
  const dbHost = configValue('DB_HOST');
  const prefixMatches = [...core.matchAll(/^\s*\$table_prefix\s*=\s*(?:'(\w+)'|getenv_docker\('(WORDPRESS_TABLE_PREFIX)',\s*'(\w+)'\))\s*;/gm)];
  const prefix = prefixMatches[0]?.[1] ?? effective(prefixMatches[0]?.[2], prefixMatches[0]?.[3]);
  requireThat(prefixMatches.length === 1 && /^\w+$/.test(prefix ?? '') && /^\w+$/.test(dbName ?? '') &&
    dbHost === dbService && configValue('WP_ENVIRONMENT_TYPE') === 'local' &&
    !/define\(\s*['"](?:MULTISITE|WP_CONTENT_DIR|WP_PLUGIN_DIR|WPMU_PLUGIN_DIR|SUNRISE)['"]/.test(core),
  'Unexpected WordPress DB, prefix or environment');
  const dbEnvKey = wrapper ? 'MARIADB_ROOT_PASSWORD' : 'MYSQL_ROOT_PASSWORD';
  const expectedDb = config.services[dbService].environment[wrapper ? 'MARIADB_DATABASE' : 'MYSQL_DATABASE'];
  requireThat(expectedDb === dbName, 'Compose DB name does not match WordPress configuration');
  for (const key of ['WP_HOME', 'WP_SITEURL']) {
    const value = configValue(key);
    requireThat(!value || stripSlash(value) === stripSlash(url.href), `${key} does not match Playwright URL`);
  }
  function sql(tool, args, options) {
    const launcher = `MYSQL_PWD="\${${dbEnvKey}}" exec "$@"`;
    return command('docker', ['exec', '-i', db.Id, 'sh', '-c', launcher, 'hc-sql', tool, '-uroot', ...args], { cwd, ...options });
  }
  const query = statement => sql('mariadb', ['--batch', '--raw', '--skip-column-names', dbName,
    '-e', `START TRANSACTION READ ONLY; ${statement}; ROLLBACK;`]).trimEnd();
  const option = name => query(`SELECT HEX(option_value) FROM ${prefix}options WHERE option_name=${sqlString(name)}`);
  const text = value => Buffer.from(value, 'hex').toString('utf8');
  for (const key of ['home', 'siteurl']) requireThat(option(key) &&
    stripSlash(text(option(key))) === stripSlash(url.href), `WordPress ${key} does not match Playwright URL`);
  requireThat(text(option('active_plugins')).includes(`${basename(packageRoot)}/bluehost-wordpress-plugin.php`),
    'Bluehost is not active on the verified target');
  const tableInventory = () => {
    const tables = query('SELECT TABLE_NAME FROM information_schema.TABLES WHERE TABLE_SCHEMA=DATABASE() ORDER BY TABLE_NAME');
    requireThat(tables.split('\n').every(name => name.startsWith(prefix)) && tables.split('\n').includes(`${prefix}options`),
      'Database contains tables outside the verified prefix');
    return tables;
  };
  tableInventory();
  const identity = { endpoint, project: config.name, composeFile, baseURL: url.href, root, dbName, prefix,
    web: web.Id, cli: cli.Id, db: db.Id, dbVolume, fingerprints, configHash: digest(core) };
  if (extra) {
    for (const key of ['composeFile', 'baseURL', 'root', 'dbName', 'prefix', 'project']) {
      requireThat(extra[key] === identity[key], `Descriptor ${key} mismatch`);
    }
    if (wrapper) requireThat(extra.marker === configValue('HC_HARNESS_ID') && extra.marker, 'Blog marker mismatch');
  }
  const wp = args => command(wrapper || join(cwd, 'node_modules/.bin/wp-env'), wrapper ? args :
    ['run', 'cli', 'wp', '--quiet', ...args], { cwd });
  return { identity, composeFile, inspect, docker, sql, query, option, text, wp, tableInventory, pluginDir, url };
}

async function localEnvironment(baseURL, info, use) {
  requireThat(info.config.workers === 1, 'Help Center snapshots require one Playwright worker on a dedicated instance');
  const env = discover(baseURL);
  const { identity: id } = env;
  const state = dirname(env.composeFile);
  const lock = join(state, '.help-center-playwright.lock');
  const token = randomUUID();
  const fd = openSync(lock, 'wx', 0o600);
  let dir, dump, checksum, baselineTables;
  let marked = false;
  let webStopped = false;
  let recover = false;
  let restored = false;
  const lease = `${id.prefix}options`;
  const optionName = 'hc_playwright_lease';
  const dumpArgs = ['--add-drop-table', '--single-transaction', '--skip-comments', '--order-by-primary', id.dbName];
  function record(phase) {
    const record = Buffer.from(JSON.stringify({ token, pid: process.pid, worker: info.workerIndex, phase, dump, checksum, id }));
    writeSync(fd, record, 0, record.length, 0);
    ftruncateSync(fd, record.length);
  }
  function sameTarget() {
    requireThat(isSameIdentity(discover(baseURL).identity, id), 'WordPress target changed after lease acquisition');
  }
  async function stopWeb() {
    if (!webStopped) {
      env.docker('stop', '--signal', 'SIGWINCH', '--time', '25', id.web);
      webStopped = true;
    }
    const state = env.inspect(id.web).State;
    requireThat(!state.Running && state.ExitCode === 0, 'WordPress did not stop gracefully');
    const deadline = Date.now() + 5_000;
    do {
      if (env.query(`SELECT COUNT(*) FROM information_schema.PROCESSLIST
        WHERE ID<>CONNECTION_ID() AND USER NOT IN ('system user','event_scheduler')`) === '0') return;
      await pause(200);
    } while (Date.now() < deadline);
    throw new Error('Another client is still using the dedicated WordPress DB');
  }
  async function startWeb() {
    if (!webStopped) return;
    env.docker('start', id.web);
    webStopped = false;
    const asset = new URL('wp-includes/js/jquery/jquery.min.js', baseURL);
    for (let i = 0; i < 30; i++) {
      const response = await fetch(asset, { signal: AbortSignal.timeout(1000), redirect: 'manual' }).catch(() => null);
      if (response?.ok && /javascript/.test(response.headers.get('content-type') ?? '')) {
        await response.body?.cancel();
        return;
      }
      await response?.body?.cancel();
      await pause(200);
    }
    throw new Error('WordPress static readiness did not recover');
  }
  try {
    record('preflight');
    sameTarget();
    requireThat(!env.option(optionName), 'Another Help Center SQL lease is already present');
    await stopWeb();
    baselineTables = env.tableInventory();
    dir = mkdtempSync(join(tmpdir(), 'hc-snapshot-'));
    dump = join(dir, 'wordpress.sql');
    const dumpFd = openSync(dump, 'wx', 0o600);
    try { env.sql('mariadb-dump', dumpArgs, { output: dumpFd, timeout: 45_000 }); }
    finally { closeSync(dumpFd); }
    const contents = readFileSync(dump);
    requireThat(contents.includes(Buffer.from(`CREATE TABLE \`${lease}\``)) && contents.length > 100, 'Incomplete WordPress snapshot');
    checksum = digest(contents);
    record('snapshot-ready');
    env.sql('mariadb', [id.dbName, '-e',
      `INSERT INTO ${lease} (option_name, option_value, autoload) VALUES ('${optionName}', '${token}', 'no')`]);
    marked = true;
    requireThat(env.text(env.option(optionName)) === token, 'Failed to confirm the WordPress SQL lease');
    const login = process.env.WP_ADMIN_USERNAME || 'admin';
    const admin = env.query(`SELECT u.ID FROM ${id.prefix}users u JOIN ${id.prefix}usermeta m ON m.user_id=u.ID
      WHERE u.user_login=${sqlString(login)} AND m.meta_key='${id.prefix}capabilities'
      AND m.meta_value LIKE '%"administrator";b:1%'`);
    requireThat(/^\d+$/.test(admin), 'Expected one verified WordPress administrator');
    sameTarget();
    const verifyWp = `
      if (get_current_user_id() !== ${admin} || !current_user_can('manage_options') ||
        get_option('${optionName}') !== '${token}' || wp_get_environment_type() !== 'local') exit(4);
      $expected=${JSON.stringify(`${env.pluginDir}/${files[2]}`)};
      if (realpath(ABSPATH) !== '${id.root}' || DB_NAME !== '${id.dbName}' ||
        $GLOBALS['table_prefix'] !== '${id.prefix}' ||
        !defined('NFD_HELPCENTER_DIR') || realpath(NFD_HELPCENTER_DIR.'/bootstrap.php') !== $expected ||
        !in_array($expected, array_map('realpath', get_included_files()), true)) exit(5);
    `;
    const configureHelpCenter = `
      $caps=new \\NewfoldLabs\\WP\\Module\\Data\\SiteCapabilities();
      $caps->set(['canAccessAI'=>false,'canAccessAIHelpCenter'=>false,'canAccessHelpCenter'=>true]);
      $cached=$caps->all(false);
      if (($cached['canAccessHelpCenter'] ?? null) !== true || ($cached['canAccessAIHelpCenter'] ?? null) !== false) exit(7);
      $enabled=\\NewfoldLabs\\WP\\Module\\Features\\isEnabled('helpCenter');
      if (is_wp_error($enabled)) exit(8);
      if ($enabled === false && \\NewfoldLabs\\WP\\Module\\Features\\enable('helpCenter') !== true) exit(8);
      if (\\NewfoldLabs\\WP\\Module\\Features\\isEnabled('helpCenter') !== true) exit(8);
    `;
    const runSeed = code => env.wp([`--path=${id.root}`, '--skip-themes', '--skip-packages', `--user=${admin}`,
      '--exec=if (!defined("DISABLE_WP_CRON")) define("DISABLE_WP_CRON", true);', 'eval', verifyWp + code]);
    const capabilityReady = () =>
      env.text(env.option('_transient_nfd_site_capabilities')).includes('"canAccessHelpCenter";b:1') &&
      Number(env.text(env.option('_transient_timeout_nfd_site_capabilities'))) > Date.now() / 1000;
    runSeed(`
      // Quiesce browser-triggered WP-Cron while this case owns the DB. Core honors
      // doing_cron within ten minutes; the snapshot restores the prior lock and queues.
      $cronLock = sprintf('%.22F', microtime(true) + 5 * MINUTE_IN_SECONDS);
      set_transient('doing_cron', $cronLock);
      if (get_transient('doing_cron') !== $cronLock) exit(10);
      \\NewfoldLabs\\WP\\Module\\Onboarding\\LoginRedirect::disable_redirect();
      $redirectKey=\\NewfoldLabs\\WP\\Module\\Onboarding\\Data\\Options::get_option_name('redirect');
      if (get_option($redirectKey) !== '0') exit(6);
      ${configureHelpCenter}
      update_option('nfd_helpcenter_data','[]');
      if (get_option('nfd_helpcenter_data') !== '[]') exit(9);
    `);
    requireThat(capabilityReady() && env.text(env.option('nfd_helpcenter_data')) === '[]',
      'Help Center seed was not stored in WordPress');
    await startWeb();
    await use({
      history: () => JSON.parse(env.text(env.option('nfd_helpcenter_data'))),
      refreshAfterLogin: async () => {
        if (capabilityReady()) return false;
        sameTarget();
        requireThat(env.text(env.option(optionName)) === token, 'SQL lease lost before the post-login seed');
        runSeed(configureHelpCenter);
        requireThat(capabilityReady(), 'Help Center capability could not be restored after login');
        await info.attach('help-center-login-capability', { body: 'Reseeded after a verified cache miss', contentType: 'text/plain' });
        return true;
      },
    });
  } finally {
    try {
      if (!marked && dump && checksum && env.text(env.option(optionName)) === token) marked = true;
      if (marked) {
        sameTarget();
        await stopWeb();
        requireThat(env.text(env.option(optionName)) === token, 'Cannot restore: SQL lease changed');
        requireThat(digest(readFileSync(dump)) === checksum, 'Cannot restore: snapshot checksum changed');
        requireThat(env.tableInventory() === baselineTables, 'Cannot restore: table inventory changed');
        const input = openSync(dump, 'r');
        try { env.sql('mariadb', [id.dbName], { input, timeout: 45_000 }); }
        finally { closeSync(input); }
        const check = join(dir, 'readback.sql');
        const out = openSync(check, 'wx', 0o600);
        try { env.sql('mariadb-dump', dumpArgs, { output: out, timeout: 45_000 }); }
        finally { closeSync(out); }
        requireThat(digest(readFileSync(check)) === checksum && !env.option(optionName), 'WordPress restore did not match the baseline');
        restored = true;
      }
      await startWeb();
    } catch (error) {
      recover = true;
      record('recovery-required');
      await info.attach('help-center-cleanup-error', { body: String(error), contentType: 'text/plain' });
      throw new Error(`Help Center cleanup failed; recovery: ${lock}`, { cause: error });
    } finally {
      closeSync(fd);
      if (!recover) {
        if (dir) rmSync(dir, { recursive: true });
        rmSync(lock);
      }
      await info.attach('help-center-restore', {
        body: JSON.stringify({ baseURL, project: id.project, fingerprints: id.fingerprints, checksum, restored, recover }),
        contentType: 'application/json',
      });
    }
  }
}

const isSameIdentity = (left, right) => JSON.stringify(left) === JSON.stringify(right);

async function loginWithForm(page, baseURL) {
  const login = new URL('wp-login.php', baseURL);
  const dashboard = new URL('wp-admin/', baseURL);
  await page.goto(login.href, { waitUntil: 'domcontentloaded' });
  const loginName = page.locator('#user_login');
  // WordPress defers initial focus. If it fires while the password is being
  // filled, the browser can type into the username and never submit the form.
  const schedulesAutofocus = await page.locator('script:not([src])').evaluateAll(scripts =>
    scripts.some(script => script.textContent.includes('wp_attempt_focus();')));
  if (schedulesAutofocus) await expect(loginName).toBeFocused();
  await loginName.fill(process.env.WP_ADMIN_USERNAME || 'admin');
  await page.locator('#user_pass').fill(process.env.WP_ADMIN_PASSWORD || 'password');
  const [response] = await Promise.all([
    page.waitForResponse(response => {
      const url = new URL(response.url());
      return url.origin === login.origin && url.pathname === login.pathname && response.request().method() === 'POST';
    }),
    page.locator('#wp-submit').click(),
  ]);
  expect([302, 303], 'WordPress must accept a real form submission').toContain(response.status());
  await page.waitForURL(url => url.origin === dashboard.origin && url.pathname.startsWith(dashboard.pathname),
    { waitUntil: 'domcontentloaded' });
}

export const localTest = test.extend({
  scenario: ['smoke', { option: true }],
  local: [async ({ baseURL }, use, info) => localEnvironment(baseURL, info, use), { timeout: 150_000 }],
  dashboard: [async ({ context, page, baseURL, scenario, local }, use, info) => {
    const audit = await auditNetwork(context, baseURL, scenario);
    try {
      await loginWithForm(page, baseURL);
      const target = new URL('wp-admin/index.php', baseURL);
      const landed = new URL(page.url());
      expect(landed.origin).toBe(target.origin);
      expect(landed.searchParams.get('page'), 'Onboarding must not capture the local login').not.toBe('nfd-onboarding');
      expect(landed.pathname.startsWith(new URL('wp-admin/', baseURL).pathname)).toBe(true);
      const adminRoot = new URL('wp-admin/', baseURL).pathname;
      const needsDashboard = ![target.pathname, adminRoot].includes(landed.pathname) || landed.searchParams.has('page');
      if (needsDashboard) {
        expect(landed.pathname).toBe(new URL('wp-admin/admin.php', baseURL).pathname);
        expect(landed.searchParams.get('page')).toBe('bluehost');
      }
      const refreshed = await local.refreshAfterLogin();
      if (needsDashboard || refreshed) {
        await page.goto(target.href, { waitUntil: 'domcontentloaded' });
      }
      await expect(page).toHaveURL(url => url.origin === target.origin &&
        [target.pathname, adminRoot].includes(url.pathname) && !url.searchParams.has('page'));
      await expect(page.locator('body.wp-admin')).toBeVisible();
      await expect(page.locator('#wpadminbar')).toBeVisible();
      await expect(page.locator(SELECTORS.helpCenterIcon).first(), 'Help Center capability must survive real login').toBeVisible();
      await audit.waitFor('read', 1, { atLeast: true });
      await use({ page, audit, history: local.history });
      if (info.status === info.expectedStatus) await audit.verify();
    } finally {
      await audit.close(info);
    }
  }, { timeout: 75_000 }],
});
