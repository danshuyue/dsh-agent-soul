/**
 * facts.js —— 引擎的机制说明（给设置页展示用）。
 *
 * 为什么单独放一份数据：
 *   设置页要回答的不是「这个开关叫什么」，而是「打开它会发生什么」。
 *   把这段说明放在代码旁边，改引擎参数时不容易忘了同步文档；
 *   放在 README 里的话，几乎必然和实际行为漂移。
 */

export const MEMORY_FACTS = Object.freeze({
  layout: [
    { key: 'index', label: '_index.md', note: '记忆总索引：模型自己写索引措辞与置顶常驻区，插件只兜底补漏掉的指针、清掉指向已删文件的死指针' },
    { key: 'topic', label: '主题 md', note: '平铺在会话工作区的 memory-md/ 下，按中文主题名分文件（如「口味偏好.md」），不建子目录' },
    { key: 'archive', label: '_archive-日期.jsonl', note: 'forget 删除前先把条目写进本地归档，归档失败就不删，永远不会无声丢记忆' }
  ],
  rules: [
    { title: '由她自己决定记什么', note: '只有 soul_memory 工具写入；后台不再用规则打分自动写库，也不再用模型后台批量提炼' },
    { title: '不衰减、不固定', note: '删掉清晰度衰减、重要度打分与 pin；觉得过时就用 forget（先归档再删），要长期留着就留在主题文件里' },
    { title: '一句话进记忆，成篇写笔记', note: '事实/偏好/约定写进主题 md；分段的第一人称观察与随笔写进 notes/ 笔记，互不占预算' },
    { title: '入库前脱敏', note: '工具写入前会先抹掉密钥、手机号、身份证、卡号、链接' },
    { title: '体积上限', note: '单个主题 md 上限 30KB，_index.md 上限 150 行；超限时提示换主题或精简' }
  ],
  budget: [
    { title: '注入的是索引 + 当句相关', note: '提示词里注入 _index.md 原文，再按当前这句话的关键词带出最多 3 条相关原句/短段落摘录（纯本地匹配，不调模型）' },
    { title: '缓存看内容哈希', note: '签名用 memory-md/ 文件内容哈希：手改 md 或外部写入下一轮必生效，不会漏掉同 mtime 的改动' },
    { title: '不带机器声明', note: '注入文案用第一人称自然语气，不再包数据边界或 untrusted_data 标签' }
  ],
  purpose: [
    { title: '目的是会衰减的', note: '四个维度各有驱动值，随时间自然回落（不再从记忆里挖目标喂驱动）' },
    { title: '惦记的事只由 soul_goal 决定', note: '目标只来自她自己调 soul_goal 或手动添加，记忆模块不再自动挖目标' },
    { title: '不是定时问候', note: '本地没有推送渠道，所以「主动」= 主动想起，由她自己决定要不要提' }
  ]
})

export const CONFIG_FACTS = Object.freeze({
  mode: [
    { value: 'stack', label: '叠加（推荐）', note: '项目人格覆盖同名小节，全局的其余部分继续生效' },
    { value: 'exclusive', label: '互斥', note: '有项目人格时全局整份不注入（dsh-agent-md 的行为）' }
  ]
})
