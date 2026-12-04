package cn.gdut.connect;

import android.net.Network;

import org.json.JSONException;
import org.json.JSONObject;

import java.io.ByteArrayInputStream;
import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.net.HttpURLConnection;
import java.net.Proxy;
import java.net.URI;
import java.net.URL;
import java.net.URLDecoder;
import java.net.URLEncoder;
import java.nio.charset.Charset;
import java.nio.charset.StandardCharsets;
import java.util.Base64;
import java.util.LinkedHashMap;
import java.util.Locale;
import java.util.Map;
import java.util.concurrent.ThreadLocalRandom;
import java.util.regex.Matcher;
import java.util.regex.Pattern;
import java.util.zip.GZIPInputStream;

/** Client for the school's Dr.COM PC portal, bound to the selected Wi-Fi network. */
public final class Portal {
    private static final String API = "/eportal/portal/";
    private static final String VERSION = "4.1.3";
    private static final int MAX_RESPONSE = 524288;
    private static final int TIMEOUT_MILLIS = 5000;
    private static final Pattern ACCOUNT = Pattern.compile("[\\p{L}\\p{N}_.@-]{1,128}");
    private static final Pattern CONTROL = Pattern.compile("[\\x00-\\x1f\\x7f]");
    private static final Map<String, String> SETTINGS = fields(
            "login_method", "1", "en_md5", "0", "password_cut", "0", "enable_r3", "0",
            "account_prefix", "1", "en_perceive", "0", "check_online_method", "0",
            "ipv6_state", "0", "io_mode", "0", "register_mode", "1", "enable_https", "0",
            "account_suffix", "");

    private Portal() {}

    public static final class PortalException extends IOException {
        public final String code;
        public final boolean retryable;

        private PortalException(String code, String message, boolean retryable) {
            super(message);
            this.code = code;
            this.retryable = retryable;
        }
    }

    public static final class Result {
        public final boolean online;
        public final String username;
        public final String balanceCny;

        private Result(boolean online, String username, String balanceCny) {
            this.online = online;
            this.username = username;
            this.balanceCny = balanceCny;
        }
    }

    private static final class Connection {
        final Network network;
        final String origin;
        final String ip;
        final String mac;
        final String vlan;

        Connection(Network network, String origin, String ip, String mac, String vlan) {
            this.network = network;
            this.origin = origin;
            this.ip = ip;
            this.mac = mac;
            this.vlan = vlan;
        }
    }

    private static final class Page {
        final int status;
        final String location;
        final String body;

        Page(int status, String location, String body) {
            this.status = status;
            this.location = location;
            this.body = body;
        }
    }

    public static String url(String campus) {
        switch (campus) {
            case "university-town":
            case "panyu": return "http://10.0.3.2/";
            case "dongfeng":
            case "longdong": return "http://10.0.3.6/";
            default: throw new IllegalArgumentException("请选择有效的校区。");
        }
    }

    public static String agreementUrl(String campus) {
        return url(campus) + "a09.htm";
    }

    public static boolean sameAccount(String configured, String observed) {
        String selected = account(configured).toLowerCase(Locale.ROOT);
        String active = account(observed).toLowerCase(Locale.ROOT);
        return !selected.isEmpty() && !active.isEmpty() && (selected.equals(active)
                || (!selected.contains("@") && active.startsWith(selected + "@")));
    }

    public static Result status(Network network, String localAddress, String campus) throws PortalException {
        return session(landing(network, url(campus), localAddress));
    }

    public static Result login(Network network, String localAddress, String campus, String username,
            String password, String ssid, boolean agreementAccepted) throws PortalException {
        String selected = account(username);
        if (selected.isEmpty() || password == null || password.isEmpty() || password.length() > 256
                || CONTROL.matcher(password).find()) {
            throw error("credentials", "请检查校园网账号和密码。");
        }

        Connection current = landing(network, url(campus), localAddress);
        Result before = session(current);
        if (before.online) return before;

        String[] controller = controller(current, true);
        if (controller == null && "university-town".equals(campus) && "gdut".equalsIgnoreCase(ssid)) {
            controller = new String[] { "172.16.254.2", "" };
        }
        // The direct-IP official page leaves these fields blank without a captive redirect.
        if (controller == null) controller = new String[] { "", "" };
        JSONObject config = settings(current, controller[0]);
        String vlan = config.optString("is_vlan");
        if (!isBinary(vlan)) throw unsupported();
        checkScript(current, false);
        checkLoginForm(current, config, agreementAccepted);
        if (vlan.equals("1")) {
            JSONObject plan = jsonp(current, API + "custom/operator", VERSION, fields("account", selected, "r", "0"));
            if (!plan.optString("code").equals("1") || !plan.optString("result").equals("ok")) {
                throw error("operator", "此账号需要在官方认证页确认套餐或首次开通。");
            }
        }

        verifyConnection(current);
        Map<String, String> credentials = connectionFields(current, controller);
        credentials.putAll(fields("login_method", "1", "user_account", ",0," + selected,
                "user_password", password, "terminal_type", "1"));
        JSONObject authentication = jsonp(current, API + "login", VERSION, credentials);
        String code = authentication.optString("ret_code");
        if (!succeeded(authentication) && !code.equals("2")) {
            // The school's browser distinguishes authentication busy/timeouts from refusal.
            switch (code) {
                case "3":
                case "6":
                case "8": throw new PortalException("temporarily-rejected", "学校认证系统繁忙或超时，稍后可以重试。", true);
                case "1": throw error("credentials", "学校拒绝该账号或密码，请核对后重试。");
                default: throw error("rejected", "学校认证未通过，请在官方网页确认账号和套餐状态。");
            }
        }
        Result verified = session(current);
        if (!verified.online) throw new PortalException("unconfirmed", "学校暂未确认当前设备在线。", true);
        return verified.username.isEmpty() ? new Result(true, selected, verified.balanceCny) : verified;
    }

    public static void logout(Network network, String localAddress, String campus, String username) throws PortalException {
        Connection current = landing(network, url(campus), localAddress);
        Result before = session(current);
        if (!before.online) return;
        if (username != null && !username.isEmpty() && !sameAccount(username, before.username)) {
            throw error("account-changed", "当前在线账号与待退出的账号不一致，请在官方网页确认。");
        }

        String[] controller = controller(current, false);
        if (controller == null) controller = new String[] { "", "" };
        JSONObject config = settings(current, controller[0]);
        String logoutMode = config.optString("ac_logout");
        if (!isBinary(logoutMode)) throw unsupported();
        checkScript(current, true);
        verifyConnection(current);
        Result latest = session(current);
        if (!latest.online) return;
        if (!latest.username.equals(before.username)) throw error("account-changed", "当前在线账号已变化，请重新确认。");

        // Placeholders and field names match the official page's own-session logout.
        Map<String, String> data = connectionFields(current, controller);
        data.putAll(fields("login_method", "1", "user_account", "drcom", "user_password", "123",
                "ac_logout", logoutMode, "register_mode", "1", "wlan_vlan_id", current.vlan));
        if (!succeeded(jsonp(current, API + "logout", VERSION, data))) {
            throw error("logout-rejected", "学校认证服务未确认退出，请在官方网页检查。");
        }
        if (session(current).online) throw new PortalException("unconfirmed", "学校暂未确认当前设备下线。", true);
    }

    private static PortalException error(String code, String message) {
        return new PortalException(code, message, false);
    }

    private static PortalException unsupported() {
        return error("unsupported", "学校认证页面当前需要手动处理，请打开官方认证网页。");
    }

    private static PortalException networkChanged() {
        return new PortalException("network-changed", "当前网络地址与校园认证页不一致，请确认已连接校园 Wi-Fi。", true);
    }

    private static PortalException unavailable() {
        return new PortalException("unavailable", "暂时无法连接此校区的认证服务。", true);
    }

    private static void checkInterrupted() throws PortalException {
        if (Thread.currentThread().isInterrupted()) throw error("cancelled", "已取消校园网认证操作。");
    }

    private static Map<String, String> fields(String... pairs) {
        Map<String, String> map = new LinkedHashMap<>();
        for (int i = 0; i < pairs.length; i += 2) map.put(pairs[i], pairs[i + 1]);
        return map;
    }

    private static Map<String, String> connectionFields(Connection current, String[] controller) {
        return fields("wlan_user_ip", current.ip, "wlan_user_ipv6", "", "wlan_user_mac", current.mac,
                "wlan_ac_ip", controller[0], "wlan_ac_name", controller[1]);
    }

    private static String account(String value) {
        if (value == null) return "";
        String result = value.trim().replaceFirst("^,[01],", "");
        return ACCOUNT.matcher(result).matches() ? result : "";
    }

    private static boolean isBinary(String value) {
        return value.equals("0") || value.equals("1");
    }

    private static boolean succeeded(JSONObject data) {
        String result = data.optString("result");
        return result.equals("1") || result.equals("ok");
    }

    private static String match(String expression, String text, int group) {
        Matcher matcher = Pattern.compile(expression).matcher(text);
        return matcher.find() ? matcher.group(group) : "";
    }

    private static String variable(String name, String html) {
        return match("\\b" + name + "\\s*=\\s*(['\"])([^'\"]*)\\1", html, 2).trim();
    }

    private static boolean ipv4(String text) {
        if (text == null || !text.matches("(?:0|[1-9]\\d{0,2})(?:\\.(?:0|[1-9]\\d{0,2})){3}")) return false;
        for (String part : text.split("\\.")) if (Integer.parseInt(part) > 255) return false;
        return true;
    }

    private static String campusIp(String... fields) {
        for (String field : fields) if (field != null && field.startsWith("10.") && ipv4(field)) return field;
        return "";
    }

    private static boolean privateController(String ip) {
        if (!ipv4(ip)) return false;
        if (ip.startsWith("10.") || ip.startsWith("192.168.")) return true;
        if (!ip.startsWith("172.")) return false;
        int second = Integer.parseInt(ip.split("\\.")[1]);
        return second >= 16 && second <= 31;
    }

    private static byte[] boundedBytes(InputStream stream, long deadline) throws IOException {
        try (InputStream input = stream; ByteArrayOutputStream output = new ByteArrayOutputStream()) {
            byte[] buffer = new byte[8192];
            for (int size; (size = input.read(buffer)) != -1;) {
                checkInterrupted();
                if (System.nanoTime() > deadline) throw unavailable();
                if (output.size() + size > MAX_RESPONSE) throw unsupported();
                output.write(buffer, 0, size);
            }
            return output.toByteArray();
        }
    }

    private static Page read(Network network, String address) throws PortalException {
        checkInterrupted();
        HttpURLConnection connection = null;
        try {
            long deadline = System.nanoTime() + TIMEOUT_MILLIS * 1_000_000L;
            connection = (HttpURLConnection) network.openConnection(new URL(address), Proxy.NO_PROXY);
            connection.setInstanceFollowRedirects(false);
            connection.setUseCaches(false);
            connection.setConnectTimeout(TIMEOUT_MILLIS);
            connection.setReadTimeout(TIMEOUT_MILLIS);
            connection.setRequestProperty("Accept-Encoding", "gzip, identity");
            connection.setRequestProperty("Cache-Control", "no-cache, no-store");
            int status = connection.getResponseCode();
            String location = connection.getHeaderField("Location");
            if (status != 200) return new Page(status, location, "");

            byte[] bytes = boundedBytes(connection.getInputStream(), deadline);
            String encoding = connection.getContentEncoding();
            if ("gzip".equals(encoding) || (bytes.length >= 2 && bytes[0] == 0x1f && (bytes[1] & 0xff) == 0x8b)) {
                bytes = boundedBytes(new GZIPInputStream(new ByteArrayInputStream(bytes)), deadline);
            } else if (encoding != null && !encoding.equals("identity")) {
                throw unsupported();
            }
            Charset charset = String.valueOf(connection.getContentType()).matches("(?i).*charset\\s*=\\s*[\"']?(gbk|gb2312|gb18030).*")
                    ? Charset.forName("GB18030") : StandardCharsets.UTF_8;
            checkInterrupted();
            return new Page(status, location, new String(bytes, charset));
        } catch (PortalException exception) {
            throw exception;
        } catch (IOException | RuntimeException exception) {
            checkInterrupted();
            // Network exception messages may contain the full credential-bearing URL.
            throw unavailable();
        } finally {
            if (connection != null) connection.disconnect();
        }
    }

    private static String content(Network network, String address) throws PortalException {
        Page page = read(network, address);
        if (page.status >= 500) throw unavailable();
        if (page.status != 200 || page.location != null || page.body.isEmpty()) throw unsupported();
        return page.body;
    }

    private static String apiAddress(Connection current, String path) {
        return current.origin.substring(0, current.origin.length() - 1) + ":801" + path;
    }

    private static JSONObject jsonp(Connection current, String path, String version, Map<String, String> params)
            throws PortalException {
        String address = path.startsWith(API) ? apiAddress(current, path) : current.origin + path.substring(1);
        String callback = "dr" + ThreadLocalRandom.current().nextInt(1000, 10000);
        Map<String, String> query = fields("callback", callback, "jsVersion", version, "lang", "zh",
                "v", Integer.toString(ThreadLocalRandom.current().nextInt(500, 10000)));
        query.putAll(params);
        StringBuilder encoded = new StringBuilder(address).append('?');
        try {
            for (Map.Entry<String, String> pair : query.entrySet()) {
                encoded.append(pair.getKey()).append('=').append(URLEncoder.encode(pair.getValue(), "UTF-8")).append('&');
            }
        } catch (IOException exception) {
            throw unsupported();
        }
        encoded.setLength(encoded.length() - 1);
        String wrapped = content(current.network, encoded.toString()).trim().replaceFirst(";\\s*$", "");
        if (!wrapped.startsWith(callback + "(") || !wrapped.endsWith(")")) throw unsupported();
        try {
            return new JSONObject(wrapped.substring(callback.length() + 1, wrapped.length() - 1));
        } catch (JSONException exception) {
            throw unsupported();
        }
    }

    private static Connection landing(Network network, String origin, String localAddress) throws PortalException {
        if (network == null || campusIp(localAddress).isEmpty()) throw networkChanged();
        String html = content(network, origin + "a79.htm");
        if (!html.contains("Dr.COMWebLoginID_") || match("(?i)src=['\"]a41\\.js\\b", html, 0).isEmpty()) throw unsupported();
        String ip = campusIp(variable("v46ip", html), variable("ss5", html), variable("v4ip", html));
        String mac = variable("ss4", html).replaceAll("[:-]", "").toUpperCase(Locale.ROOT);
        String vlan = variable("vlanid", html);
        if (!localAddress.equals(ip)) throw networkChanged();
        if (!mac.matches("[0-9A-F]{12}") || !vlan.matches("\\d{1,4}") || Integer.parseInt(vlan) > 4095) throw unsupported();
        return new Connection(network, origin, ip, mac, vlan);
    }

    private static void verifyConnection(Connection current) throws PortalException {
        Connection fresh = landing(current.network, current.origin, current.ip);
        if (!fresh.mac.equals(current.mac) || !fresh.vlan.equals(current.vlan)) throw networkChanged();
    }

    private static Result session(Connection current) throws PortalException {
        JSONObject data = jsonp(current, "/drcom/chkstatus", "4.X", fields());
        if (!campusIp(data.optString("v46ip"), data.optString("ss5"), data.optString("v4ip")).equals(current.ip)) {
            throw networkChanged();
        }
        String result = data.optString("result");
        if (!isBinary(result)) throw unsupported();
        if (result.equals("0")) return new Result(false, "", null);
        String balance = null;
        String fee = data.optString("fee");
        if (data.optString("fsele").equals("1") && fee.matches("-?\\d{1,12}") && !fee.equals("1234567890")) {
            balance = String.format(Locale.ROOT, "%.2f", (Long.parseLong(fee) / 100) / 100.0);
        }
        return new Result(true, account(data.optString("uid")), balance);
    }

    private static String[] controller(Connection current, boolean login) throws PortalException {
        String[] candidates = login
                ? new String[] { current.origin, "http://captive.apple.com/hotspot-detect.html" }
                : new String[] { current.origin };
        for (String candidate : candidates) {
            Page page;
            try {
                page = read(current.network, candidate);
            } catch (PortalException exception) {
                if (exception.code.equals("cancelled")) throw exception;
                continue;
            }
            String destination = page.location != null ? page.location
                    : match("(?i)\\b(?:window\\.)?location(?:\\.href)?\\s*=\\s*['\"]([^'\"]+)['\"]", page.body, 1);
            try {
                URI redirect = URI.create(candidate).resolve(destination.replace("&amp;", "&"));
                URI origin = URI.create(current.origin);
                if (!"http".equals(redirect.getScheme()) || !origin.getHost().equals(redirect.getHost())
                        || (redirect.getPort() != -1 && redirect.getPort() != 80) || redirect.getRawUserInfo() != null
                        || (!"/a79.htm".equals(redirect.getPath()) && !"/".equals(redirect.getPath()))
                        || redirect.getRawQuery() == null) continue;
                Map<String, String> params = fields();
                for (String param : redirect.getRawQuery().split("&")) {
                    String[] pair = param.split("=", 2);
                    if (pair.length == 2) params.put(pair[0].toLowerCase(Locale.ROOT), URLDecoder.decode(pair[1], "UTF-8"));
                }
                String ip = first(params, "wlanacip", "acip", "switchip", "nasip", "nas-ip");
                String name = first(params, "wlanacname", "sysname", "nasname", "nas-name");
                if (privateController(ip) && name.length() <= 128 && !CONTROL.matcher(name).find()) return new String[] {ip, name};
            } catch (IOException | IllegalArgumentException ignored) {
                // A redirect with unknown syntax is not a controller hint.
            }
        }
        return null;
    }

    private static String first(Map<String, String> params, String... keys) {
        for (String key : keys) {
            String value = params.get(key);
            if (value != null && !value.isEmpty()) return value;
        }
        return "";
    }

    private static String base64(String value) {
        return Base64.getEncoder().encodeToString(value.getBytes(StandardCharsets.UTF_8));
    }

    private static JSONObject settings(Connection current, String controller) throws PortalException {
        JSONObject envelope = jsonp(current, API + "page/loadConfig", "4.X", fields(
                "program_index", "", "wlan_vlan_id", current.vlan, "wlan_user_ip", base64(current.ip),
                "wlan_user_ipv6", "", "wlan_user_ssid", "", "wlan_user_areaid", "",
                "wlan_ac_ip", base64(controller), "wlan_ap_mac", "000000000000", "gw_id", "000000000000"));
        JSONObject config = envelope.optJSONObject("data");
        if (!envelope.optString("code").equals("1") || config == null) throw unsupported();
        for (Map.Entry<String, String> expected : SETTINGS.entrySet()) {
            if (!config.has(expected.getKey()) || !config.optString(expected.getKey()).equals(expected.getValue())) throw unsupported();
        }
        return config;
    }

    private static void checkScript(Connection current, boolean logout) throws PortalException {
        String script = content(current.network, current.origin + "a40.js");
        String signature = logout ? "portal_logout\\s*:\\s*function\\b" : "login\\.login_portal\\s*=\\s*function\\b";
        if (!VERSION.equals(match("\\bjsVersion\\s*=\\s*['\"]([\\d.]+)['\"]", script, 1))
                || match(signature, script, 0).isEmpty()) throw unsupported();
    }

    private static void checkLoginForm(Connection current, JSONObject config, boolean agreementAccepted) throws PortalException {
        String program = config.optString("program_index");
        String page = config.optString("page_index");
        if (!program.matches("[A-Za-z0-9_-]{1,80}") || !page.matches("[A-Za-z0-9_-]{1,80}")) throw unsupported();
        String template = content(current.network, apiAddress(current, "/eportal/extern/" + program + "/" + page + "/pc.js"))
                .replace("\\\"", "\"").replace("\\'", "'");
        if (match("\\bbodyContent\\s*=", template, 0).isEmpty() || match("name=['\"]DDDDD['\"]", template, 0).isEmpty()
                || match("name=['\"]upass['\"]", template, 0).isEmpty()) throw unsupported();
        Matcher inputs = Pattern.compile("(?i)<(?:input|select|div)\\b[^>]*>").matcher(template);
        while (inputs.find()) {
            String tag = inputs.group();
            String name = match("(?i)\\bname\\s*=\\s*['\"]([^'\"]+)['\"]", tag, 1).toLowerCase(Locale.ROOT);
            switch (name) {
                case "captcha":
                    if (match("(?i)display\\s*:\\s*none|\\btype\\s*=\\s*['\"]hidden['\"]", tag, 0).isEmpty()) throw unsupported();
                    break;
                case "c1":
                    if (!agreementAccepted || match("(?i)href\\s*=\\s*['\"]a09\\.htm['\"]", template, 0).isEmpty()) {
                        throw error("agreement", "请先在软件中阅读并同意学校的上网免责声明。");
                    }
                    break;
                case "isp_select":
                case "isp_radio":
                case "checkiomode":
                case "checkperceive":
                    throw unsupported();
                default:
                    break;
            }
        }
    }
}
