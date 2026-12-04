package cn.gdut.connect;

import android.app.Activity;
import android.app.AlertDialog;

final class LegalNotice {
    private static final String CONTENT = """
            GDUT Connect 是个人独立开发的第三方工具。校名、客户端和平台名称用于识别所引用的服务或适用平台。

            请使用学校分配给本人的账号，遵守学校的认证、设备和账号使用规定。遇到额外验证或访问限制时，按学校指引完成。

            设置、凭据和日志由本机保存。学校无线网关通过 HTTP 接收认证信息，传输缺少加密和服务端身份验证，请仅在已确认的可信校园网上使用。认证页探测会访问固定地址，不携带凭据。打开校方服务时，相关信息由对应服务处理。开启设备共享时，同一局域网内的配对设备会加密交换设备状态。

            软件尽力辅助连接。联网情况由实际网络和设备决定，账号状态、余额和计费以学校记录为准。相关责任和救济适用法律规定。
            """;

    private LegalNotice() {}

    static void show(Activity activity) {
        new AlertDialog.Builder(activity)
                .setTitle("软件使用声明")
                .setMessage(CONTENT)
                .setPositiveButton("关闭", null)
                .show();
    }
}
