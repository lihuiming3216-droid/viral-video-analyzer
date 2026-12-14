import { listProviderSettings } from "@/lib/database";
import { listAiSettings } from "@/lib/ai/settings";
import { requireAdmin } from "@/lib/require-admin";
import { AdminTopbar } from "../AdminTopbar";
import { PurposeForm, SharedProviderForm } from "./SettingsForms";

export const dynamic = "force-dynamic";

export default async function AdminProvidersPage() {
  await requireAdmin();
  const [settings, purposes] = await Promise.all([listProviderSettings(), listAiSettings()]);
  return <>
    <AdminTopbar title="模型与接口设置" />
    <div className="provider-settings">
      <div className="admin-card provider-note">
        <h2>按用途配置，互不替代</h2>
        <p>表格视频任务只提取口播、返回视频文件和中文翻译，不调用视频分析模型。</p>
        <p>保存设置不会请求模型，也不会重跑旧任务。选定接口出错会报错，不自动换模型。</p>
      </div>
      {purposes.filter(setting => setting.config.purpose === "translation").map(setting => <PurposeForm key={JSON.stringify(setting)} {...setting} />)}
      <h2>共享接口与密钥</h2>
      <p>中文翻译可沿用下面的共享配置，也可在各自卡片内填写独立接口和密钥。密钥加密保存，只显示是否已配置。</p>
      {settings.map(setting => <SharedProviderForm key={setting.provider + setting.updatedAt} setting={setting}
        environmentKeyAvailable={setting.provider === "openai" && setting.baseUrl === "https://api.openai.com/v1" && Boolean(process.env.OPENAI_API_KEY?.trim())} />)}
    </div>
  </>;
}
