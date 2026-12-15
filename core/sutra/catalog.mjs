// Model services the built-in agent can connect to with your own key.
//
// Every entry except Anthropic speaks the OpenAI Chat Completions format with
// tool calling. Base URLs come from each service's public documentation; they
// are starting points the user can edit, because services move them.
//
//   id        stable identifier, used in settings and as the saved key's name
//   group     where it is listed in the picker
//   api       'anthropic' (Messages API) or 'openai' (Chat Completions)
//   baseUrl   may contain {placeholders} the user fills in; '' means "paste yours"
//   keyVar    environment variable read when no key was saved in the app
//   auth      how the key is sent: 'bearer' (default), 'api-key' or 'none'
//   regions   alternative base URLs for the same service
//   examples  a few long-lived model names, shown as suggestions only
//   note      one sentence the user should know before choosing it

export const GROUPS = ['Model makers', 'Gateways', 'Hosted open models', 'Cloud platforms', 'China', 'On your machine', 'Other'];

export const CATALOG = [
  // ---- Model makers -------------------------------------------------------
  { id: 'anthropic', label: 'Anthropic', group: 'Model makers', api: 'anthropic', baseUrl: 'https://api.anthropic.com',
    keyVar: 'ANTHROPIC_API_KEY', keyUrl: 'https://console.anthropic.com/settings/keys',
    examples: ['claude-opus-5-5', 'claude-sonnet-5-5', 'claude-haiku-5-5'], note: 'Also works after `ant auth login`, without a key.' },
  { id: 'openai', label: 'OpenAI', group: 'Model makers', api: 'openai', baseUrl: 'https://api.openai.com/v1',
    keyVar: 'OPENAI_API_KEY', keyUrl: 'https://platform.openai.com/api-keys' },
  { id: 'google', label: 'Google Gemini', group: 'Model makers', api: 'openai', baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai',
    keyVar: 'GEMINI_API_KEY', keyUrl: 'https://aistudio.google.com/apikey', note: 'Uses the OpenAI-compatible endpoint of the Gemini API.' },
  { id: 'xai', label: 'xAI Grok', group: 'Model makers', api: 'openai', baseUrl: 'https://api.x.ai/v1',
    keyVar: 'XAI_API_KEY', keyUrl: 'https://console.x.ai' },
  { id: 'meta', label: 'Meta (Muse Spark)', group: 'Model makers', api: 'openai', baseUrl: 'https://api.meta.ai/v1',
    keyVar: 'META_API_KEY', keyUrl: 'https://developer.meta.com/ai/', examples: ['muse-spark-1.1'],
    note: 'The address and model name come from Meta\'s Model API documentation and have not been tried. Check both against your Meta dashboard.' },
  { id: 'meta-llama', label: 'Meta Llama API', group: 'Model makers', api: 'openai', baseUrl: 'https://api.llama.com/compat/v1',
    keyVar: 'LLAMA_API_KEY', keyUrl: 'https://llama.developer.meta.com' },
  { id: 'mistral', label: 'Mistral', group: 'Model makers', api: 'openai', baseUrl: 'https://api.mistral.ai/v1',
    keyVar: 'MISTRAL_API_KEY', keyUrl: 'https://console.mistral.ai/api-keys', examples: ['mistral-large-latest', 'codestral-latest'] },
  { id: 'deepseek', label: 'DeepSeek', group: 'Model makers', api: 'openai', baseUrl: 'https://api.deepseek.com',
    keyVar: 'DEEPSEEK_API_KEY', keyUrl: 'https://platform.deepseek.com/api_keys', examples: ['deepseek-chat', 'deepseek-reasoner'] },
  { id: 'cohere', label: 'Cohere', group: 'Model makers', api: 'openai', baseUrl: 'https://api.cohere.ai/compatibility/v1',
    keyVar: 'COHERE_API_KEY', keyUrl: 'https://dashboard.cohere.com/api-keys' },
  { id: 'perplexity', label: 'Perplexity', group: 'Model makers', api: 'openai', baseUrl: 'https://api.perplexity.ai',
    keyVar: 'PERPLEXITY_API_KEY', keyUrl: 'https://www.perplexity.ai/settings/api', examples: ['sonar', 'sonar-pro'],
    note: 'Search-first models. Most do not call tools, so the agent can answer but not edit files.' },

  // ---- Gateways: one key, many models -------------------------------------
  { id: 'openrouter', label: 'OpenRouter', group: 'Gateways', api: 'openai', baseUrl: 'https://openrouter.ai/api/v1',
    keyVar: 'OPENROUTER_API_KEY', keyUrl: 'https://openrouter.ai/keys', note: 'Model names look like maker/model.' },
  { id: 'vercel', label: 'Vercel AI Gateway', group: 'Gateways', api: 'openai', baseUrl: 'https://ai-gateway.vercel.sh/v1',
    keyVar: 'AI_GATEWAY_API_KEY', keyUrl: 'https://vercel.com/ai-gateway' },
  { id: 'cloudflare-gateway', label: 'Cloudflare AI Gateway', group: 'Gateways', api: 'openai',
    baseUrl: 'https://gateway.ai.cloudflare.com/v1/{account_id}/{gateway_id}/compat',
    keyVar: 'CLOUDFLARE_API_TOKEN', keyUrl: 'https://dash.cloudflare.com/?to=/:account/ai/ai-gateway',
    note: 'Replace {account_id} and {gateway_id}. Model names look like provider/model.' },
  { id: 'opencode-zen', label: 'OpenCode Zen', group: 'Gateways', api: 'openai', baseUrl: 'https://opencode.ai/zen/v1',
    keyVar: 'OPENCODE_API_KEY', keyUrl: 'https://opencode.ai/zen' },
  { id: 'requesty', label: 'Requesty', group: 'Gateways', api: 'openai', baseUrl: 'https://router.requesty.ai/v1',
    keyVar: 'REQUESTY_API_KEY', keyUrl: 'https://app.requesty.ai' },
  { id: 'aihubmix', label: 'AIHubMix', group: 'Gateways', api: 'openai', baseUrl: 'https://aihubmix.com/v1',
    keyVar: 'AIHUBMIX_API_KEY', keyUrl: 'https://aihubmix.com' },
  { id: 'github-models', label: 'GitHub Models', group: 'Gateways', api: 'openai', baseUrl: 'https://models.github.ai/inference',
    keyVar: 'GITHUB_TOKEN', keyUrl: 'https://github.com/settings/tokens', note: 'Needs a token with the models permission.' },
  { id: 'huggingface', label: 'Hugging Face', group: 'Gateways', api: 'openai', baseUrl: 'https://router.huggingface.co/v1',
    keyVar: 'HF_TOKEN', keyUrl: 'https://huggingface.co/settings/tokens' },

  // ---- Hosted open models -------------------------------------------------
  { id: 'groq', label: 'Groq', group: 'Hosted open models', api: 'openai', baseUrl: 'https://api.groq.com/openai/v1',
    keyVar: 'GROQ_API_KEY', keyUrl: 'https://console.groq.com/keys' },
  { id: 'cerebras', label: 'Cerebras', group: 'Hosted open models', api: 'openai', baseUrl: 'https://api.cerebras.ai/v1',
    keyVar: 'CEREBRAS_API_KEY', keyUrl: 'https://cloud.cerebras.ai' },
  { id: 'together', label: 'Together AI', group: 'Hosted open models', api: 'openai', baseUrl: 'https://api.together.xyz/v1',
    keyVar: 'TOGETHER_API_KEY', keyUrl: 'https://api.together.ai/settings/api-keys' },
  { id: 'fireworks', label: 'Fireworks AI', group: 'Hosted open models', api: 'openai', baseUrl: 'https://api.fireworks.ai/inference/v1',
    keyVar: 'FIREWORKS_API_KEY', keyUrl: 'https://fireworks.ai/account/api-keys' },
  { id: 'deepinfra', label: 'DeepInfra', group: 'Hosted open models', api: 'openai', baseUrl: 'https://api.deepinfra.com/v1/openai',
    keyVar: 'DEEPINFRA_API_KEY', keyUrl: 'https://deepinfra.com/dash/api_keys' },
  { id: 'sambanova', label: 'SambaNova', group: 'Hosted open models', api: 'openai', baseUrl: 'https://api.sambanova.ai/v1',
    keyVar: 'SAMBANOVA_API_KEY', keyUrl: 'https://cloud.sambanova.ai/apis' },
  { id: 'nvidia', label: 'NVIDIA NIM', group: 'Hosted open models', api: 'openai', baseUrl: 'https://integrate.api.nvidia.com/v1',
    keyVar: 'NVIDIA_API_KEY', keyUrl: 'https://build.nvidia.com' },
  { id: 'hyperbolic', label: 'Hyperbolic', group: 'Hosted open models', api: 'openai', baseUrl: 'https://api.hyperbolic.xyz/v1',
    keyVar: 'HYPERBOLIC_API_KEY', keyUrl: 'https://app.hyperbolic.xyz/settings' },
  { id: 'venice', label: 'Venice', group: 'Hosted open models', api: 'openai', baseUrl: 'https://api.venice.ai/api/v1',
    keyVar: 'VENICE_API_KEY', keyUrl: 'https://venice.ai/settings/api' },
  { id: 'chutes', label: 'Chutes', group: 'Hosted open models', api: 'openai', baseUrl: 'https://llm.chutes.ai/v1',
    keyVar: 'CHUTES_API_KEY', keyUrl: 'https://chutes.ai' },
  { id: 'featherless', label: 'Featherless', group: 'Hosted open models', api: 'openai', baseUrl: 'https://api.featherless.ai/v1',
    keyVar: 'FEATHERLESS_API_KEY', keyUrl: 'https://featherless.ai' },

  // ---- Cloud platforms ----------------------------------------------------
  { id: 'cloudflare', label: 'Cloudflare Workers AI', group: 'Cloud platforms', api: 'openai',
    baseUrl: 'https://api.cloudflare.com/client/v4/accounts/{account_id}/ai/v1',
    keyVar: 'CLOUDFLARE_API_TOKEN', keyUrl: 'https://dash.cloudflare.com/profile/api-tokens',
    note: 'Replace {account_id}. Model names start with @cf/.' },
  { id: 'azure', label: 'Azure OpenAI', group: 'Cloud platforms', api: 'openai', baseUrl: 'https://{resource}.openai.azure.com/openai/v1',
    keyVar: 'AZURE_OPENAI_API_KEY', auth: 'api-key', keyUrl: 'https://portal.azure.com',
    note: 'Replace {resource}. The model name is your deployment name.' },
  { id: 'bedrock', label: 'Amazon Bedrock', group: 'Cloud platforms', api: 'openai', baseUrl: 'https://bedrock-runtime.{region}.amazonaws.com/openai/v1',
    keyVar: 'AWS_BEARER_TOKEN_BEDROCK', keyUrl: 'https://console.aws.amazon.com/bedrock',
    note: 'Replace {region}, for example us-east-1. Needs a Bedrock API key, not IAM credentials.' },
  { id: 'digitalocean', label: 'DigitalOcean', group: 'Cloud platforms', api: 'openai', baseUrl: 'https://inference.do-ai.run/v1',
    keyVar: 'DIGITALOCEAN_INFERENCE_KEY', keyUrl: 'https://cloud.digitalocean.com/gen-ai' },

  // ---- China --------------------------------------------------------------
  { id: 'moonshot', label: 'Moonshot AI (Kimi)', group: 'China', api: 'openai', baseUrl: 'https://api.moonshot.ai/v1',
    regions: [{ label: 'International', baseUrl: 'https://api.moonshot.ai/v1' }, { label: 'Mainland China', baseUrl: 'https://api.moonshot.cn/v1' }],
    keyVar: 'MOONSHOT_API_KEY', keyUrl: 'https://platform.moonshot.ai/console/api-keys' },
  { id: 'zhipu', label: 'Zhipu AI (GLM, Z.ai)', group: 'China', api: 'openai', baseUrl: 'https://api.z.ai/api/paas/v4',
    regions: [{ label: 'International (Z.ai)', baseUrl: 'https://api.z.ai/api/paas/v4' }, { label: 'Mainland China (BigModel)', baseUrl: 'https://open.bigmodel.cn/api/paas/v4' }],
    keyVar: 'ZAI_API_KEY', keyUrl: 'https://z.ai/manage-apikey/apikey-list' },
  { id: 'alibaba', label: 'Alibaba Cloud (Qwen)', group: 'China', api: 'openai', baseUrl: 'https://dashscope-intl.aliyuncs.com/compatible-mode/v1',
    regions: [{ label: 'International (Singapore)', baseUrl: 'https://dashscope-intl.aliyuncs.com/compatible-mode/v1' }, { label: 'Mainland China', baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1' }],
    keyVar: 'DASHSCOPE_API_KEY', keyUrl: 'https://bailian.console.alibabacloud.com/?tab=model#/api-key', examples: ['qwen-max', 'qwen-plus', 'qwen-turbo'] },
  { id: 'minimax', label: 'MiniMax', group: 'China', api: 'openai', baseUrl: 'https://api.minimax.io/v1',
    regions: [{ label: 'International', baseUrl: 'https://api.minimax.io/v1' }, { label: 'Mainland China', baseUrl: 'https://api.minimaxi.com/v1' }],
    keyVar: 'MINIMAX_API_KEY', keyUrl: 'https://platform.minimax.io' },
  { id: 'volcengine', label: 'Volcano Engine (Doubao)', group: 'China', api: 'openai', baseUrl: 'https://ark.cn-beijing.volces.com/api/v3',
    regions: [{ label: 'Mainland China (Volcano Engine)', baseUrl: 'https://ark.cn-beijing.volces.com/api/v3' }, { label: 'International (BytePlus)', baseUrl: 'https://ark.ap-southeast.bytepluses.com/api/v3' }],
    keyVar: 'ARK_API_KEY', keyUrl: 'https://console.volcengine.com/ark', note: 'The model name is a model id or your endpoint id.' },
  { id: 'baidu', label: 'Baidu Qianfan (ERNIE)', group: 'China', api: 'openai', baseUrl: 'https://qianfan.baidubce.com/v2',
    keyVar: 'QIANFAN_API_KEY', keyUrl: 'https://console.bce.baidu.com/qianfan' },
  { id: 'tencent', label: 'Tencent Hunyuan', group: 'China', api: 'openai', baseUrl: 'https://api.hunyuan.cloud.tencent.com/v1',
    keyVar: 'HUNYUAN_API_KEY', keyUrl: 'https://console.cloud.tencent.com/hunyuan' },
  { id: 'siliconflow', label: 'SiliconFlow', group: 'China', api: 'openai', baseUrl: 'https://api.siliconflow.com/v1',
    regions: [{ label: 'International', baseUrl: 'https://api.siliconflow.com/v1' }, { label: 'Mainland China', baseUrl: 'https://api.siliconflow.cn/v1' }],
    keyVar: 'SILICONFLOW_API_KEY', keyUrl: 'https://cloud.siliconflow.com/account/ak' },
  { id: 'stepfun', label: 'StepFun', group: 'China', api: 'openai', baseUrl: 'https://api.stepfun.com/v1',
    keyVar: 'STEPFUN_API_KEY', keyUrl: 'https://platform.stepfun.com' },
  { id: 'lingyi', label: '01.AI (Yi)', group: 'China', api: 'openai', baseUrl: 'https://api.lingyiwanwu.com/v1',
    keyVar: 'LINGYI_API_KEY', keyUrl: 'https://platform.lingyiwanwu.com' },
  { id: 'iflytek', label: 'iFlytek Spark', group: 'China', api: 'openai', baseUrl: 'https://spark-api-open.xf-yun.com/v1',
    keyVar: 'SPARK_API_PASSWORD', keyUrl: 'https://console.xfyun.cn/services', note: 'The key is the "APIPassword" from the console.' },
  { id: 'baichuan', label: 'Baichuan AI', group: 'China', api: 'openai', baseUrl: 'https://api.baichuan-ai.com/v1',
    keyVar: 'BAICHUAN_API_KEY', keyUrl: 'https://platform.baichuan-ai.com' },
  { id: 'modelscope', label: 'ModelScope', group: 'China', api: 'openai', baseUrl: 'https://api-inference.modelscope.cn/v1',
    keyVar: 'MODELSCOPE_API_KEY', keyUrl: 'https://modelscope.cn/my/myaccesstoken' },

  // ---- On your machine ----------------------------------------------------
  { id: 'ollama', label: 'Ollama', group: 'On your machine', api: 'openai', baseUrl: 'http://localhost:11434/v1', auth: 'none', local: true,
    note: 'Choose a model that supports tools.' },
  { id: 'lmstudio', label: 'LM Studio', group: 'On your machine', api: 'openai', baseUrl: 'http://localhost:1234/v1', auth: 'none', local: true },
  { id: 'llamacpp', label: 'llama.cpp server', group: 'On your machine', api: 'openai', baseUrl: 'http://localhost:8080/v1', auth: 'none', local: true },
  { id: 'vllm', label: 'vLLM', group: 'On your machine', api: 'openai', baseUrl: 'http://localhost:8000/v1', auth: 'none', local: true },
  { id: 'jan', label: 'Jan', group: 'On your machine', api: 'openai', baseUrl: 'http://localhost:1337/v1', auth: 'none', local: true },
  { id: 'litellm', label: 'LiteLLM proxy', group: 'On your machine', api: 'openai', baseUrl: 'http://localhost:4000/v1',
    keyVar: 'LITELLM_API_KEY', local: true, note: 'The key is optional unless your proxy requires one.' },

  // ---- Anything else ------------------------------------------------------
  { id: 'custom-openai', label: 'Other OpenAI-compatible service', group: 'Other', api: 'openai', baseUrl: '',
    note: 'Any service with a /chat/completions endpoint. Paste its base URL.' },
  { id: 'custom-anthropic', label: 'Other Anthropic-compatible service', group: 'Other', api: 'anthropic', baseUrl: '',
    note: 'Any service with a /v1/messages endpoint. Paste its base URL without /v1.' }
];

export const preset = id => CATALOG.find(entry => entry.id === id);
