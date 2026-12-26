/** 工具参数描述，供外部 Agent 自发现调用约定。 */
export interface MoyuToolParameter {
	name: string;
	type: 'string' | 'number' | 'boolean' | 'object';
	required: boolean;
	description: string;
}

/** 单个可调用能力的自描述信息。 */
export interface MoyuToolDescriptor {
	/** 稳定工具名，与 public API 方法名一致。 */
	name: string;
	/** 中文简介。 */
	description: string;
	/** 在 obsidian eval 中可执行的完整调用表达式。 */
	api: string;
	/** 函数签名。 */
	signature: string;
	/** 参数列表；空数组表示无参数。 */
	parameters: MoyuToolParameter[];
	/** 返回值说明。 */
	returns: string;
	/** 是否返回 Promise。 */
	async: boolean;
	/** PowerShell 下可直接执行的 CLI 命令（需先 cd 到目标笔记仓库目录）。 */
	cli: string;
}

const API = "app.plugins.plugins['moyu-mode'].api";
const cli = (expression: string): string => `obsidian eval "code=${expression}"`;
const asyncCall = (method: string): string => `(async () => await ${API}.${method}())()`;

/**
 * 插件对外能力的唯一清单。新增 public API 方法时同步追加一条，
 * verify.mjs 会断言清单与 api 上的方法一一对应。
 */
export const TOOL_CATALOG: readonly MoyuToolDescriptor[] = [
	{
		name: 'tools',
		description: '获取本插件所有可调用工具的名称、简介、API 路径、参数、返回值与 CLI 示例。',
		api: `${API}.tools()`,
		signature: 'tools(): MoyuToolDescriptor[]',
		parameters: [],
		returns: 'MoyuToolDescriptor[]，包含 tools 自身在内的完整工具清单。',
		async: false,
		cli: cli(`${API}.tools()`),
	},
	{
		name: 'getCurrentWebState',
		description: '获取当前摸鱼网页标签的只读状态快照（站点 id、真实地址、标题、可见、激活与钉住状态）。',
		api: `${API}.getCurrentWebState()`,
		signature: 'getCurrentWebState(): MoyuWebState | null',
		parameters: [],
		returns: 'MoyuWebState 对象，含 siteId、url、title、visible、active、pinned；未打开网页标签时返回 null。',
		async: false,
		cli: cli(`${API}.getCurrentWebState()`),
	},
	{
		name: 'getSelection',
		description: '获取当前网页经正文校验的鼠标划选文本；失焦回退后仍读取后台视图缓存的最近一次有效划选。',
		api: `${API}.getSelection()`,
		signature: 'getSelection(): Promise<string>',
		parameters: [],
		returns: '划选文本字符串；不在页面正文中的错误选区返回空字符串；无网页标签或注入失败时抛错。',
		async: true,
		cli: cli(asyncCall('getSelection')),
	},
	{
		name: 'getSelectionStatus',
		description: '获取最后一次划选的校验状态，用于判断选区是否真实存在于页面正文中。',
		api: `${API}.getSelectionStatus()`,
		signature: 'getSelectionStatus(): Promise<SelectionState>',
		parameters: [],
		returns: 'SelectionState 对象，含 text、inPage、currentInPage、source、url、bodyLength 等字段；inPage 为 true 表示真实选区。',
		async: true,
		cli: cli(asyncCall('getSelectionStatus')),
	},
	{
		name: 'getPageText',
		description: '获取当前网页正文文本，包含可读的同源 iframe 内容。',
		api: `${API}.getPageText()`,
		signature: 'getPageText(): Promise<string>',
		parameters: [],
		returns: '页面正文字符串；无网页标签或注入失败时抛错。',
		async: true,
		cli: cli(asyncCall('getPageText')),
	},
];

/** 返回清单副本，避免外部代码修改内部定义。 */
export function getToolCatalog(): MoyuToolDescriptor[] {
	return TOOL_CATALOG.map((tool) => ({
		...tool,
		parameters: tool.parameters.map((parameter) => ({ ...parameter })),
	}));
}
