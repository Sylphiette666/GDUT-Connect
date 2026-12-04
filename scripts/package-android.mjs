import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { constants, existsSync } from 'node:fs';
import { access, chmod, mkdir, mkdtemp, readFile, readdir, rename, rm, stat, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const project = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const android = join(project, 'android');
const app = join(android, 'app');
const source = join(app, 'src', 'main');
const gradle = await readFile(join(app, 'build.gradle'), 'utf8');
const packageName = gradle.match(/applicationId ['"]([^'"]+)['"]/)?.[1];
const versionName = gradle.match(/versionName ['"]([^'"]+)['"]/)?.[1];
const versionCode = gradle.match(/versionCode (\d+)/)?.[1];
const compileSdk = gradle.match(/compileSdk (\d+)/)?.[1];
const minSdk = gradle.match(/minSdk (\d+)/)?.[1];
const targetSdk = gradle.match(/targetSdk (\d+)/)?.[1];
if (![packageName, versionName, versionCode, compileSdk, minSdk, targetSdk].every(Boolean)) {
  throw new Error('Android build.gradle is missing package, version or SDK information.');
}

const macCache = join(homedir(), 'Library', 'Caches', 'gdut-connect-build');
const androidSdk = process.env.ANDROID_SDK_ROOT || process.env.ANDROID_HOME || (
  existsSync(join(macCache, 'android-sdk', 'platforms', `android-${compileSdk}`, 'android.jar'))
    ? join(macCache, 'android-sdk') : join(homedir(), 'Library', 'Android', 'sdk')
);
const buildTools = join(androidSdk, 'build-tools', process.env.GDUT_ANDROID_BUILD_TOOLS || '36.0.0');
const platform = process.env.GDUT_ANDROID_PLATFORM_JAR || join(androidSdk, 'platforms', `android-${compileSdk}`, 'android.jar');
const fallback = process.env.GDUT_ANDROID_TOOLCHAIN;
const javaBin = process.env.JAVA_HOME ? join(process.env.JAVA_HOME, 'bin') : '';
const java = join(javaBin, 'java');
const javac = join(javaBin, 'javac');
const jar = join(javaBin, 'jar');
const keytool = join(javaBin, 'keytool');
const aapt2 = join(fallback || buildTools, 'aapt2');
const zipalign = join(buildTools, 'zipalign');
const alias = 'gdutconnect-release';
const keyBase = process.platform === 'darwin' ? join(homedir(), 'Library', 'Application Support')
  : process.env.LOCALAPPDATA || process.env.XDG_DATA_HOME || join(homedir(), '.local', 'share');
const signingDir = process.env.GDUT_ANDROID_SIGNING_DIR || join(keyBase, 'GDUTConnect signing');
const keystore = join(signingDir, 'release.p12');
const passFile = join(signingDir, 'release-password');

// In case the caller's umask allows group access, keep new signing files private.
process.umask(0o077);

function run(command, args, { cwd, capture = false } = {}) {
  const child = spawnSync(command, args, { cwd, encoding: 'utf8', stdio: capture ? 'pipe' : 'inherit' });
  if (child.error) throw child.error;
  if (child.status !== 0) {
    throw new Error(`${basename(command)} failed${child.stderr ? `\n${child.stderr.trim()}` : ''}`);
  }
  return child.stdout ?? '';
}

async function contents(path, extension) {
  const results = [];
  for (const entry of await readdir(path, { withFileTypes: true })) {
    const item = join(path, entry.name);
    if (entry.isDirectory()) results.push(...await contents(item, extension));
    else if (item.endsWith(extension)) results.push(item);
  }
  return results.sort();
}

async function signingKey() {
  await mkdir(signingDir, { recursive: true, mode: 0o700 });
  if (existsSync(keystore)) {
    await access(passFile, constants.R_OK);
    return;
  }
  const lock = join(signingDir, '.initializing');
  try {
    await mkdir(lock);
  } catch (error) {
    if (error.code !== 'EEXIST') throw error;
    throw new Error('Signing key initialization is already in progress. Check the signing directory before retrying.');
  }
  try {
    if (existsSync(keystore)) return;
    if (!existsSync(passFile)) {
      await writeFile(passFile, `${randomBytes(32).toString('base64url')}\n`, { mode: 0o600, flag: 'wx' });
    }
    const temporaryKey = join(lock, 'release.p12');
    run(keytool, [
      '-genkeypair', '-alias', alias, '-keyalg', 'RSA', '-keysize', '3072', '-validity', '10000',
      '-dname', 'CN=GDUT Connect, O=GDUT Connect', '-storetype', 'PKCS12', '-keystore', temporaryKey,
      '-storepass:file', passFile, '-keypass:file', passFile,
    ]);
    await chmod(temporaryKey, 0o600);
    await rename(temporaryKey, keystore);
  } finally {
    await rm(lock, { recursive: true, force: true });
  }
}

async function fallbackSign(work, input, output) {
  const helper = join(work, 'SignApk.java');
  await writeFile(helper, `
import com.android.apksig.ApkSigner;
import com.android.apksig.ApkVerifier;
import java.io.File;
import java.nio.file.Files;
import java.nio.file.Path;
import java.security.KeyStore;
import java.security.PrivateKey;
import java.security.cert.X509Certificate;
import java.util.Arrays;
import java.util.List;

class SignApk {
  public static void main(String[] args) throws Exception {
    char[] password = Files.readString(Path.of(args[1])).strip().toCharArray();
    File output = new File(args[3]);
    try {
      KeyStore store = KeyStore.getInstance(new File(args[0]), password);
      String alias = args[4];
      var config = new ApkSigner.SignerConfig.Builder(alias,
          (PrivateKey) store.getKey(alias, password),
          List.of((X509Certificate) store.getCertificate(alias))).build();
      new ApkSigner.Builder(List.of(config)).setInputApk(new File(args[2])).setOutputApk(output)
          .setV1SigningEnabled(false).setV2SigningEnabled(true).setV3SigningEnabled(true).build().sign();
    } finally {
      Arrays.fill(password, (char) 0);
    }
    var result = new ApkVerifier.Builder(output).build().verify();
    if (!result.isVerified() || !result.isVerifiedUsingV2Scheme() || !result.isVerifiedUsingV3Scheme()) {
      throw new IllegalStateException("APK signature verification failed: " + result.getErrors());
    }
    System.out.println("APK Signature Scheme v2 and v3 verified.");
  }
}
`);
  run(java, ['-cp', join(fallback, 'apksig.jar'), helper, keystore, passFile, input, output, alias]);
}

async function build(work) {
  await access(platform, constants.R_OK);
  await access(aapt2, constants.X_OK);
  const classes = join(work, 'classes');
  const generated = join(work, 'generated');
  const dex = join(work, 'dex');
  await Promise.all([mkdir(classes), mkdir(generated), mkdir(dex)]);

  const manifest = join(work, 'AndroidManifest.xml');
  const text = await readFile(join(source, 'AndroidManifest.xml'), 'utf8');
  await writeFile(manifest, text.replace('<manifest ', `<manifest package="${packageName}" `));
  const resources = join(work, 'resources.zip');
  const unsigned = join(work, 'unsigned.apk');
  const javaArchive = join(work, 'classes.jar');

  run(aapt2, ['compile', '--dir', join(source, 'res'), '-o', resources]);
  run(aapt2, [
    'link', '-I', platform, '--manifest', manifest, '--min-sdk-version', minSdk, '--target-sdk-version', targetSdk,
    '--version-code', versionCode, '--version-name', versionName, '--java', generated, '-o', unsigned, resources,
  ]);
  const javaFiles = [...await contents(join(source, 'java'), '.java'), ...await contents(generated, '.java')];
  run(javac, ['--release', '17', '-cp', platform, '-d', classes, ...javaFiles]);
  run(jar, ['--create', '--file', javaArchive, '-C', classes, '.']);
  const d8Args = ['--lib', platform, '--min-api', minSdk, '--output', dex, javaArchive];
  if (fallback) run(java, ['-cp', join(fallback, 'r8.jar'), 'com.android.tools.r8.D8', ...d8Args]);
  else run(join(buildTools, 'd8'), d8Args);
  const dexFiles = (await readdir(dex)).filter((file) => /^classes\d*\.dex$/.test(file));
  if (!dexFiles.includes('classes.dex')) throw new Error('D8 did not create classes.dex.');
  run('zip', ['-q', unsigned, ...dexFiles], { cwd: dex });

  let input = unsigned;
  if (existsSync(zipalign)) {
    input = join(work, 'aligned.apk');
    run(zipalign, ['-f', '4', unsigned, input]);
  }
  await signingKey();
  const output = join(work, 'signed.apk');
  if (fallback) {
    await fallbackSign(work, input, output);
  } else {
    const apksigner = join(buildTools, 'apksigner');
    run(apksigner, ['sign', '--ks', keystore, '--ks-key-alias', alias, '--ks-pass', `file:${passFile}`,
      '--v1-signing-enabled', 'false', '--v2-signing-enabled', 'true', '--v3-signing-enabled', 'true', '--out', output, input]);
    run(apksigner, ['verify', '--verbose', '--print-certs', output]);
  }
  if (existsSync(zipalign)) run(zipalign, ['-c', '4', output]);
  const info = run(aapt2, ['dump', 'badging', output], { capture: true });
  const config = run(aapt2, ['dump', 'xmltree', '--file', 'AndroidManifest.xml', output], { capture: true });
  if (!info.includes(`package: name='${packageName}'`) || !info.includes(`versionName='${versionName}'`) ||
      !info.includes(`launchable-activity: name='${packageName}.MainActivity'`) || info.includes('application-debuggable') ||
      !info.includes("uses-permission: name='android.permission.RECEIVE_BOOT_COMPLETED'") ||
      !info.includes("uses-permission: name='android.permission.FOREGROUND_SERVICE_SPECIAL_USE'") ||
      !/:allowBackup\([^)]*\)=false/u.test(config) || !/:networkSecurityConfig\([^)]*\)=@/u.test(config)) {
    throw new Error('The signed APK app ID, launcher, permissions or privacy settings do not match the release configuration.');
  }
  const destination = process.env.GDUT_ANDROID_OUTPUT || join(project, 'dist', `GDUTConnect-${versionName}-Android.apk`);
  await mkdir(dirname(destination), { recursive: true });
  const staging = await mkdtemp(join(dirname(destination), '.gdut-android-'));
  try {
    const staged = join(staging, basename(destination));
    await writeFile(staged, await readFile(output), { mode: 0o644 });
    await chmod(staged, 0o644);
    await rename(staged, destination);
  } finally {
    await rm(staging, { recursive: true, force: true });
  }
  console.log(`Android APK verified: ${destination} (${(await stat(destination)).size} bytes)`);
}

const work = await mkdtemp(join(tmpdir(), 'gdut-android-build-'));
try {
  await build(work);
} finally {
  await rm(work, { recursive: true, force: true });
}
