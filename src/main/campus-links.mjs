export const campusLinkGroups = [
  {
    title: '校内认证',
    icon: 'wifi',
    links: [
      { id: 'town', name: '大学城、番禺校区认证', url: 'http://10.0.3.2/', detail: '连接校内 Wi-Fi 后打开' },
      { id: 'east', name: '东风路、龙洞校区认证', url: 'http://10.0.3.6/', detail: '连接校内 Wi-Fi 后打开' },
    ],
  },
  {
    title: '账号与账单',
    icon: 'wallet',
    links: [
      { id: 'balance', name: '校园网自助服务', url: 'https://selfmanager.gdut.edu.cn/', detail: '在应用内查看余额、办理续费' },
      { id: 'subscription', name: '开户与续费说明', url: 'https://nic.gdut.edu.cn/info/1009/1315.htm', detail: '查看办理流程和充值说明' },
      { id: 'unified-campus', name: '智慧广工统一门户', url: 'https://ehall.gdut.edu.cn/', detail: '进入学校数字校园服务' },
      { id: 'identity', name: '统一身份账号帮助', url: 'https://authserver.gdut.edu.cn/authserver/index.do', detail: '查找账号激活与密码找回入口' },
    ],
  },
  {
    title: '客户端与指南',
    icon: 'devices',
    links: [
      { id: 'client', name: '官方 Dr.COM 客户端', url: 'https://selfmanager.gdut.edu.cn/Dr.COM/', detail: 'Windows、macOS 和 Linux 下载' },
      { id: 'wifi-guide', name: '校园 Wi-Fi 连接指南', url: 'https://nic.gdut.edu.cn/info/1029/2396.htm', detail: '查看电脑和手机的无线接入指引' },
      { id: 'apple-guide', name: '苹果设备连接指南', url: 'https://nic.gdut.edu.cn/info/1029/2401.htm', detail: '查看校区认证地址和苹果设备设置' },
      { id: 'dorm-guide', name: '宿舍网络自助排障', url: 'https://nic.gdut.edu.cn/info/1029/2747.htm', detail: '处理宿舍无线和有线故障' },
    ],
  },
  {
    title: '校外访问',
    icon: 'lock',
    links: [
      { id: 'student-vpn', name: '学生 VPN', url: 'https://stuvpn.gdut.edu.cn/', detail: '从校外访问校内资源' },
      { id: 'staff-vpn', name: '教工 VPN', url: 'https://vpn.gdut.edu.cn/', detail: '进入教工远程办公接入' },
    ],
  },
  {
    title: '报障与支持',
    icon: 'log',
    links: [
      { id: 'repair', name: '校园网报障', url: 'https://nic.gdut.edu.cn/wybz.htm', detail: '查询电话、微信及现场报修方式' },
      { id: 'faq', name: '网络服务常见问题', url: 'https://nic.gdut.edu.cn/wybz/cjwt.htm', detail: '排查认证、连接和客户端问题' },
      { id: 'contact', name: '网络中心联系方式', url: 'https://nic.gdut.edu.cn/zxgk/lxwm.htm', detail: '查询各校区服务点和办公时间' },
    ],
  },
];

const approved = new Map(campusLinkGroups.flatMap(({ links }) => links.map((link) => [link.id, link])));
export const findCampusLink = (id) => approved.get(id);
