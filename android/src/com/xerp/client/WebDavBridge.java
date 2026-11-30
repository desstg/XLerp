package com.xerp.client;

import android.util.Base64;
import android.util.Log;

import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.security.cert.X509Certificate;
import java.util.zip.GZIPInputStream;

import javax.net.ssl.HostnameVerifier;
import javax.net.ssl.HttpsURLConnection;
import javax.net.ssl.SSLContext;
import javax.net.ssl.TrustManager;
import javax.net.ssl.X509TrustManager;

/**
 * 单机模式下的 WebDAV 客户端（原生实现）。
 *
 * 为什么需要它：
 *   单机模式的业务代码跑在 WebView 里（见 src/local/server-local.js），
 *   其中 davReq() 用的是 fetch()。浏览器对 WebDAV 有两个硬限制：
 *     1) CORS：群晖/坚果云不会返回 Access-Control-Allow-Origin，fetch 直接被拦；
 *     2) 自定义方法：PROPFIND / MKCOL / MOVE 会被预检 OPTIONS 拦下。
 *   服务器模式下 fetch 跑在 Node 里，没有这些问题，所以只有单机模式要兜底。
 *
 * 实现要点：
 *   - 用 HttpURLConnection，零第三方依赖（不引 OkHttp，不增体积）
 *   - 支持任意方法（PROPFIND 等），setRequestMethod 允许自定义
 *   - 支持自签名证书（群晖默认是自签，用户不会去装 CA）——见 insecureSsl
 *   - 返回 JSON 给 JS：{ status, ok, body, headers }，body 统一按 UTF-8 字符串
 *   - 同步阻塞，调用方（JS）应放在 await 里；它在 WebView 的 JS 线程外执行
 */
final class WebDavBridge {

    private static final String TAG = "XerpDav";
    private static final int CONNECT_TIMEOUT = 15000;
    private static final int READ_TIMEOUT = 90000;
    /** 备份文件可能几十 MB，设个上限防止 OOM */
    private static final int MAX_BODY = 64 * 1024 * 1024;

    /** HttpURLConnection 白名单里的方法，其余的要靠反射改 */
    private static final java.util.HashSet<String> ALLOWED = new java.util.HashSet<>(java.util.Arrays.asList(
            "GET", "POST", "HEAD", "OPTIONS", "PUT", "DELETE", "TRACE", "PATCH"));

    private WebDavBridge() { }

    /**
     * 把连接对象的实际请求方法改成 m（如 PROPFIND / MKCOL / COPY / MOVE）。
     *
     * HttpURLConnection 把 method 存成 protected 字段，且校验只发生在
     * setRequestMethod() 里——绕过校验后直接改字段就行。
     * HttpsURLConnectionImpl 是包装类，真正发包的是内部的 delegate，
     * 所以两个对象的字段都要尝试改一遍。
     */
    private static void setRawMethod(HttpURLConnection conn, String m) {
        try {
            java.lang.reflect.Field f = HttpURLConnection.class.getDeclaredField("method");
            f.setAccessible(true);
            f.set(conn, m);
        } catch (Exception e) {
            Log.w(TAG, "改 method 字段失败（外层）：", e);
        }
        // HttpsURLConnectionImpl 里包着一个 delegate（sun.net.www.protocol.https.DelegateHttpsURLConnection）
        try {
            java.lang.reflect.Field df = conn.getClass().getDeclaredField("delegate");
            df.setAccessible(true);
            Object delegate = df.get(conn);
            if (delegate != null) {
                java.lang.reflect.Field f2 = HttpURLConnection.class.getDeclaredField("method");
                f2.setAccessible(true);
                f2.set(delegate, m);
            }
        } catch (Throwable ignored) {
            // delegate 不存在（纯 HTTP 连接）或字段名不同，忽略
        }
    }

    /**
     * 发一个 WebDAV 请求。
     *
     * @param method  HTTP 方法（GET/PUT/PROPFIND/MKCOL/DELETE/MOVE/HEAD…）
     * @param url     完整地址
     * @param body    请求体（null 表示没有）
     * @param auth    已经拼好的 Authorization 头值（"Basic xxx"），可为 null
     * @param extraHeaders 额外头，格式 "Key: Value\nKey: Value"（可为 null）
     * @return JSON 字符串：{"status":207,"ok":true,"body":"...","error":null}
     */
    static String request(String method, String url, String body, String auth, String extraHeaders) {
        HttpURLConnection conn = null;
        try {
            URL u = new URL(url);
            conn = (HttpURLConnection) u.openConnection();

            // 群晖 WebDAV 默认自签证书，用户不会为了备份去装根证书，这里放行
            if (conn instanceof HttpsURLConnection) {
                try {
                    HttpsURLConnection h = (HttpsURLConnection) conn;
                    h.setSSLSocketFactory(insecureSsl().getSocketFactory());
                    h.setHostnameVerifier(allHosts());
                } catch (Exception e) {
                    Log.w(TAG, "配置信任所有证书失败：", e);
                }
            }

            String m = (method == null ? "GET" : method).toUpperCase();

            // ⚠ HttpURLConnection 只允许 OPTIONS/GET/HEAD/POST/PUT/DELETE/TRACE/PATCH，
            //   直接 setRequestMethod("PROPFIND") 会抛 ProtocolException。
            //   绕法：先设成允许的 POST（保证输出流等状态正常），再用反射把
            //   method 字段改成真的方法名。HttpURLConnection.method 是 protected，
            //   HttpsURLConnectionImpl 里真正发出去用的是 delegate 的 method，
            //   所以两边都要改，哪边不存在就跳过。
            boolean custom = !ALLOWED.contains(m);
            conn.setRequestMethod(custom ? "POST" : m);
            if (custom) setRawMethod(conn, m);

            conn.setConnectTimeout(CONNECT_TIMEOUT);
            conn.setReadTimeout(READ_TIMEOUT);
            conn.setInstanceFollowRedirects(true);
            conn.setUseCaches(false);
            // 不接受 gzip：备份 JSON 本来就压缩过，解压反而多一层
            conn.setRequestProperty("Accept-Encoding", "identity");
            if (auth != null && !auth.isEmpty()) conn.setRequestProperty("Authorization", auth);
            if (extraHeaders != null && !extraHeaders.isEmpty()) {
                for (String line : extraHeaders.split("\n")) {
                    int i = line.indexOf(':');
                    if (i > 0) {
                        String k = line.substring(0, i).trim();
                        String v = line.substring(i + 1).trim();
                        if (!k.isEmpty()) conn.setRequestProperty(k, v);
                    }
                }
            }

            if (body != null) {
                conn.setDoOutput(true);
                byte[] bytes = body.getBytes(StandardCharsets.UTF_8);
                conn.setFixedLengthStreamingMode(bytes.length);
                OutputStream os = conn.getOutputStream();
                try {
                    os.write(bytes);
                    os.flush();
                } finally {
                    try { os.close(); } catch (Exception ignored) { }
                }
            } else if ("PUT".equalsIgnoreCase(method) || "POST".equalsIgnoreCase(method)) {
                // PUT/POST 空 body 也要走输出流，否则某些服务器认为请求不完整
                conn.setDoOutput(true);
                conn.setFixedLengthStreamingMode(0);
                try { conn.getOutputStream().close(); } catch (Exception ignored) { }
            }

            int status = conn.getResponseCode();
            // 注意：PROPFIND 成功是 207（Multi-Status），401/403 也要能读到 body
            InputStream is;
            if (status >= 400) is = conn.getErrorStream();
            else is = conn.getInputStream();
            String text = readBody(is, conn.getContentEncoding());
            return json(status, text, null);

        } catch (Exception e) {
            String msg = e.getClass().getSimpleName() + ": " + String.valueOf(e.getMessage());
            Throwable c = e.getCause();
            if (c != null && c.getMessage() != null) msg += " (" + c.getMessage() + ")";
            Log.w(TAG, "WebDAV 请求失败 " + method + " " + url + " -> " + msg);
            return json(-1, null, msg);
        } finally {
            if (conn != null) {
                try { conn.disconnect(); } catch (Exception ignored) { }
            }
        }
    }

    /** 把 Authorization 头的值算出来（Basic base64(user:pass)） */
    static String basicAuth(String user, String pass) {
        if (user == null) user = "";
        if (pass == null) pass = "";
        String raw = user + ":" + pass;
        return "Basic " + Base64.encodeToString(raw.getBytes(StandardCharsets.UTF_8), Base64.NO_WRAP);
    }

    /* ---------- 内部工具 ---------- */

    private static String readBody(InputStream is, String encoding) throws IOException {
        if (is == null) return "";
        boolean gzip = encoding != null && encoding.toLowerCase().contains("gzip");
        InputStream in = gzip ? new GZIPInputStream(is) : is;
        try {
            ByteArrayOutputStream bos = new ByteArrayOutputStream();
            byte[] buf = new byte[8192];
            int n, total = 0;
            while ((n = in.read(buf)) > 0) {
                total += n;
                if (total > MAX_BODY) throw new IOException("响应体超过 " + (MAX_BODY / 1048576) + "MB，已中止");
                bos.write(buf, 0, n);
            }
            return new String(bos.toByteArray(), StandardCharsets.UTF_8);
        } finally {
            try { in.close(); } catch (Exception ignored) { }
            if (in != is) {
                try { is.close(); } catch (Exception ignored) { }
            }
        }
    }

    /** 拼 JSON。body 可能很大（备份文件），手动转义比引库省事 */
    private static String json(int status, String body, String error) {
        StringBuilder sb = new StringBuilder(body == null ? 16384 : body.length() + 256);
        sb.append("{\"status\":").append(status);
        sb.append(",\"ok\":").append(status >= 200 && status < 400);
        sb.append(",\"error\":");
        if (error == null) sb.append("null");
        else escape(sb, error);
        sb.append(",\"body\":");
        if (body == null) sb.append("null");
        else escape(sb, body);
        sb.append('}');
        return sb.toString();
    }

    private static void escape(StringBuilder sb, String s) {
        sb.append('"');
        int len = s.length();
        for (int i = 0; i < len; i++) {
            char c = s.charAt(i);
            switch (c) {
                case '"':  sb.append("\\\""); break;
                case '\\': sb.append("\\\\"); break;
                case '\n': sb.append("\\n"); break;
                case '\r': sb.append("\\r"); break;
                case '\t': sb.append("\\t"); break;
                case '\b': sb.append("\\b"); break;
                case '\f': sb.append("\\f"); break;
                default:
                    if (c < 0x20) sb.append(String.format("\\u%04x", (int) c));
                    else sb.append(c);
            }
        }
        sb.append('"');
    }

    /** 信任所有证书（群晖自签） */
    private static SSLContext insecureSsl() throws Exception {
        TrustManager[] tm = new TrustManager[]{ new X509TrustManager() {
            @Override public void checkClientTrusted(X509Certificate[] chain, String authType) { }
            @Override public void checkServerTrusted(X509Certificate[] chain, String authType) { }
            @Override public X509Certificate[] getAcceptedIssuers() { return new X509Certificate[0]; }
        }};
        SSLContext ctx = SSLContext.getInstance("TLS");
        ctx.init(null, tm, new java.security.SecureRandom());
        return ctx;
    }

    private static HostnameVerifier allHosts() {
        return (hostname, session) -> true;
    }
}
