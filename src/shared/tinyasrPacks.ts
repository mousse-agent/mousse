/**
 * The language packs of TinyASR (Telegram), `models/<name>.tzf.gz` in `TelegramMessenger/TinyASR` at
 * `TINYASR_REVISION`: what each recognizes, by the code the pack itself names (a dialect or a way of
 * writing has its own), and its packed and unpacked bytes. Of a language several packs know it is here
 * once, in the pack the repository's own `models.json` names for it: English in `en-ru-uk`, which got
 * 6.6% of the words of 59 FLEURS recordings wrong, `en-es-it-pt` 8.4%. `en-fa` adds no language.
 */
export const TINYASR_REVISION = '0b8ad96c026b90e3d47e20fa2b3d7b0c87a68239'

export interface TinyAsrPack {
  name: string
  languages: Readonly<Record<string, string>>
  /** In millions, counted from the pack's float32 checkpoint. */
  parameters: number
  size: number
  sha256: string
  packedSize: number
  packedSha256: string
}

export const TINYASR_PACKS: readonly TinyAsrPack[] = [
  {
    name: 'en-ru-uk',
    languages: { en: 'English', ru: 'Russian', uk: 'Ukrainian' },
    parameters: 66,
    size: 38257705,
    sha256: '78ab8bfdf294829dcc804ec9403283bb9ce4e69483ea59812c49ea5934b7ee69',
    packedSize: 33400935,
    packedSha256: '5215d4e6c90b9c119f1267862d83833ba5b6ea9c28c5df4ebefe4265e26f2f53'
  },
  {
    name: 'en-es-it-pt',
    languages: { es: 'Spanish', it: 'Italian', pt: 'Portuguese' },
    parameters: 66,
    size: 36923569,
    sha256: '93d31b5893148bc52012611ad0075fd84d1b51eee5b32bac8fca39fa1c8afdf3',
    packedSize: 32201841,
    packedSha256: '7f2dcfcf16abd076769291aff538afa48ae08697c1ec69b90c7b9896f28b2e20'
  },
  {
    name: 'fr-de',
    languages: { fr: 'French', de: 'German' },
    parameters: 62,
    size: 37013290,
    sha256: '18d414e8063fc51930fde88790432d1072043f8a23962c494371471d3cdbb4dc',
    packedSize: 32274593,
    packedSha256: 'bad824503ae2250abab9004e36e863746e540209e01200a2294314e185a6b226'
  },
  {
    name: 'nl-sv-no-da-is-af',
    languages: { nl: 'Dutch', sv: 'Swedish', 'no-Bokmål': 'Norwegian (Bokmål)', 'no-Nynorsk': 'Norwegian (Nynorsk)', da: 'Danish', is: 'Icelandic', af: 'Afrikaans' },
    parameters: 66,
    size: 42774575,
    sha256: 'e1e95c3cee91f2c3f812ef772588260b91312858924b791976af831baa1604be',
    packedSize: 38278216,
    packedSha256: 'f3953e13b986071c11fc333ae6d9ca973fc0a67e9364fb5203e4ac7082e8d234'
  },
  {
    name: 'pl-cs-sk',
    languages: { pl: 'Polish', cs: 'Czech', sk: 'Slovak' },
    parameters: 63,
    size: 39697123,
    sha256: '85fe86f3c4dd21c290d8e564def1b3c0b45c92590a39f17baf3205d16189ca84',
    packedSize: 31813763,
    packedSha256: '66ecf9a7b787e9dc77e8b1eb56357e38f309101ea8c531825b34961f8da891fd'
  },
  {
    name: 'hu-fi-et',
    languages: { hu: 'Hungarian', fi: 'Finnish', et: 'Estonian' },
    parameters: 69,
    size: 42240304,
    sha256: '0195c174615b8ebf537631b4d7e701afccb4267fbca371d0db6b58ab89790566',
    packedSize: 37774766,
    packedSha256: '1a9748a89206e1dd0d34111d36e9c26e6ce81118da9258287601adcaaebca353'
  },
  {
    name: 'lt-lv',
    languages: { lt: 'Lithuanian', lv: 'Latvian' },
    parameters: 67,
    size: 41175992,
    sha256: '6b9cd898258b9e7eef85879e0b41a2af56e91ca6975aa5a570ef3e5f3b388148',
    packedSize: 36807639,
    packedSha256: '908d833e27a77289c20ff114b9567e45836d33eb7b79af037df649906b7d6991'
  },
  {
    name: 'ro-sq',
    languages: { ro: 'Romanian', sq: 'Albanian' },
    parameters: 67,
    size: 41175750,
    sha256: '4e87e1938a0ec5c6e709c9e8188cb206e70c85abaa02097ce4ea2d7e6da335bf',
    packedSize: 36809390,
    packedSha256: '3ded1e7a2330cf38ebabbf1521d90f91ab6f3c32fbf01be009910fc190546d91'
  },
  {
    name: 'bg-sr-hr-bs-sl-mk',
    languages: { bg: 'Bulgarian', sr: 'Serbian (Cyrillic)', sr_latn: 'Serbian (Latin)', hr: 'Croatian', bs: 'Bosnian', sl: 'Slovenian', mk: 'Macedonian' },
    parameters: 64,
    size: 41178617,
    sha256: 'e368b3d48c6cf6d33f7b601eda3eed32c29240ac84ee03950daedcc41e4f9eb3',
    packedSize: 36792910,
    packedSha256: '5a0818f88129b4ca15a6e5684901329a056661d9b8b8025d69ac8bb242d9d189'
  },
  {
    name: 'el',
    languages: { el: 'Greek' },
    parameters: 64,
    size: 40113843,
    sha256: '1812d4438bf59356ffc03658f2a6889b59a7dec00269f3735a0c7465e55c5c6a',
    packedSize: 35845004,
    packedSha256: 'd3f8672c1908d2bcc34c92ee33b32ea89deea0c0e94559b923d5b4a7f3cc2361'
  },
  {
    name: 'be',
    languages: { be: 'Belarusian' },
    parameters: 67,
    size: 41182431,
    sha256: '9a7deed4e0a6d5e9a6c700b4f50a450fccd0866c13aebea8cd6600aca3491e40',
    packedSize: 36771925,
    packedSha256: '550c75a2e67f7d9a8f9a294a30d174ea3d4e6823035ce7905581f034c406f744'
  },
  {
    name: 'hi-mr-ur',
    languages: { hi: 'Hindi', 'hi-Deva': 'Hindi (only Devanagari)', mr: 'Marathi', 'mr-Deva': 'Marathi (only Devanagari)', ur: 'Urdu' },
    parameters: 61,
    size: 42916681,
    sha256: '8b936c34c4aa1857425c016e5e304db87419129d3509835fd539ade5ddd4a133',
    packedSize: 31845582,
    packedSha256: 'e3e961db0dfb0fc7508b70015280a1e7aae97d5a458840ca08b7d475e59a94ed'
  },
  {
    name: 'bn',
    languages: { bn: 'Bengali' },
    parameters: 64,
    size: 40115488,
    sha256: '4ffebaba81f6b29ea4a17e36c7027469b582ef53bd813c640176db3418bb8d04',
    packedSize: 35834382,
    packedSha256: 'acf676cdf33b97072f83224a5af7af105f1a4d86d7e448b6a4afc5d387cba791'
  },
  {
    name: 'gu-bn-pa-si-or-as',
    languages: { gu: 'Gujarati', pa: 'Punjabi', si: 'Sinhala', or: 'Odia', as: 'Assamese' },
    parameters: 70,
    size: 42788832,
    sha256: '51e11a0bd0b8f4d5ca1f5fd30211fb9f5f06e9de6a19a7a14af079e7c96bbab1',
    packedSize: 38290793,
    packedSha256: '5199fb8981ed019731d7baa1b078043607814b9c10ee76f0ef741a4583d9c83d'
  },
  {
    name: 'ta-te-kn-ml',
    languages: { ta: 'Tamil', te: 'Telugu', kn: 'Kannada', ml: 'Malayalam' },
    parameters: 71,
    size: 43324246,
    sha256: 'f00f25e36f8c93b2fa5dc013551082da6084efc23154eab9f60aaf35500659e4',
    packedSize: 38749394,
    packedSha256: '650a602c38c3472f0edc7aed79419fa059dc1b8887dc2e49e2333503add04853'
  },
  {
    name: 'zh',
    languages: { 'zh-Hans': 'Chinese (Simplified)', 'zh-Hant': 'Chinese (Traditional)' },
    parameters: 67,
    size: 49852403,
    sha256: '77e634e6b16298862169df056b9f279dc9d4fd13f982eccc4f690c86a35e1bdd',
    packedSize: 37248428,
    packedSha256: '533cd1ccf30fc6f4e0308dfa81f80f0323bacc51a927c1850a24e7a8e176bb59'
  },
  {
    name: 'yue',
    languages: { yue: 'Cantonese' },
    parameters: 73,
    size: 44359429,
    sha256: 'a1976fee77ded43003a17bfd6c77645b264c79b3d09543e2bb07d26fa648132c',
    packedSize: 39728127,
    packedSha256: '8e7cce5aed5c546930259bb7f0eb5073b72194c2a403775b5b30e00c32fec29e'
  },
  {
    name: 'ja',
    languages: { ja: 'Japanese', 'ja-Hira': 'Japanese (Hiragana)', 'ja-Kana': 'Japanese (Katakana)' },
    parameters: 67,
    size: 43302166,
    sha256: 'a26b9d0a81371d26fd8bb53feff6488051496d9843da86a74f5838dc560b6da8',
    packedSize: 38764152,
    packedSha256: 'a45ae9ceefd835f445129186d305162ee40a2c7603b2c8bd762e4a51cbb303d7'
  },
  {
    name: 'ko',
    languages: { ko: 'Korean' },
    parameters: 69,
    size: 42241406,
    sha256: 'e35c44fd5da9f41daed7a7a2f18ef5cf3c00946a828de698258a28dce367dc4b',
    packedSize: 37771646,
    packedSha256: '90628502ceb88b0d06f7d47a0d01f2a2c5be7ff5df940050c8a58837396a24f0'
  },
  {
    name: 'vi',
    languages: { vi: 'Vietnamese' },
    parameters: 67,
    size: 41179177,
    sha256: '6c4f2ad58ad6444bae8c636c98d0ed6ef8305f266bac5769d948dcb366ade31f',
    packedSize: 36794068,
    packedSha256: '57435cb0ccc03aabd571b15fe550dcb5474f7abc75d4e7f541aaa7d5cf6d25fe'
  },
  {
    name: 'th-lo',
    languages: { th: 'Thai', lo: 'Lao' },
    parameters: 67,
    size: 41183271,
    sha256: '2d80ed75a6ac3e7e7bf7a584f8ec3c879e82f100e5d0a5559147623e1764a42e',
    packedSize: 36804870,
    packedSha256: '0293cfe94a3a344c308365e348570427d6436f7bcc737da961d69eedc4c2b7d8'
  },
  {
    name: 'en-km',
    languages: { km: 'Khmer' },
    parameters: 62,
    size: 34618350,
    sha256: '5ab914b9d8e694ebfbb97483e732b0988ba2921baf4d36ce65f75182ca8d92d1',
    packedSize: 30127841,
    packedSha256: '3c967ecf85208ef859f8610084df306b844f01a82f072aeda1413f960774d590'
  },
  {
    name: 'my',
    languages: { my: 'Burmese' },
    parameters: 63,
    size: 40117529,
    sha256: '98a6517d220300f8fe9ff2a40b54097a0157149f2efbdf3bc453377b4c65ea09',
    packedSize: 35838550,
    packedSha256: 'd0deec7b8c745e5f66424c3b98e745d300b0c5f881372a040216dfcbdffda7ce'
  },
  {
    name: 'id-ms',
    languages: { id: 'Indonesian', ms: 'Malay' },
    parameters: 62,
    size: 37020915,
    sha256: '6cf71c6dff66da4e56b82cba4aa1b2042674cd3da3ba599e84e9fdf9b3533b3b',
    packedSize: 31307736,
    packedSha256: '5f4dc3a9a59b4ffbac3dfcef3cbd487c1859cb3967f38c1400e7a85230ae7eac'
  },
  {
    name: 'ar',
    languages: { ar: 'Arabic', 'ar-EG': 'Arabic (Egypt)', 'ar-Levantine': 'Arabic (Levant)', 'ar-Gulf': 'Arabic (Gulf)', 'ar-IQ': 'Arabic (Iraq)', 'ar-MA': 'Arabic (Morocco)', 'ar-DZ': 'Arabic (Algeria)', 'ar-TN': 'Arabic (Tunisia)', 'ar-LY': 'Arabic (Libya)', 'ar-SD': 'Arabic (Sudan)', 'ar-YE': 'Arabic (Yemen)', 'ar-MR': 'Arabic (Mauritania)' },
    parameters: 61,
    size: 47732701,
    sha256: '9d7104277ee5cb5e6e2b66ad135ea1eea841ea43b1eb4108227e1ad47bcfaf41',
    packedSize: 31288180,
    packedSha256: 'ab77dcb6a17fd2b4b0d0ecf1534f6b1147ab28dbabcd6e5a4c4340bdd5eeb4e3'
  },
  {
    name: 'fa',
    languages: { fa: 'Persian' },
    parameters: 64,
    size: 40114515,
    sha256: 'a80a02ad9ebf8d07b44ab748f7117a76406dab060b4db24d919095e4aab18d8e',
    packedSize: 35815690,
    packedSha256: '88dce8f9af55e337f325834222808017fe5764a35e5a8ac52375b4779808e71f'
  },
  {
    name: 'he',
    languages: { he: 'Hebrew' },
    parameters: 65,
    size: 42249722,
    sha256: '5e31c234cc34fa53237b0064ddf077f2d82379948b7897390817b63c9e6e02bf',
    packedSize: 37799563,
    packedSha256: 'dcda824d137c690816796803af6dfccaab82beb3a1d9387e446803b12aa2d365'
  },
  {
    name: 'ku',
    languages: { 'ku-Kurmanji': 'Kurdish (Kurmanji)', 'ku-Sorani': 'Kurdish (Sorani)' },
    parameters: 67,
    size: 41178347,
    sha256: '0c0a05fb7876b20ebe3abbe58ccddf56f2294561bd75ee175e4a8939f26d20ca',
    packedSize: 36787158,
    packedSha256: '142e1985f19571e75761fecd7d40d27d67f6c21090e4245cdebbb28205b08ae8'
  },
  {
    name: 'am',
    languages: { am: 'Amharic' },
    parameters: 67,
    size: 41182851,
    sha256: 'a055c0c0e7b50a5ee20f1a7185f8da096138e3f6f863abac93cb2eae8f4b59e6',
    packedSize: 36730123,
    packedSha256: '51a75b6df8bdc1b1d220015c5a9849499dfe63b8e1c59b7e9d4fa5777f6bb827'
  },
  {
    name: 'tr-az',
    languages: { tr: 'Turkish', az: 'Azerbaijani' },
    parameters: 61,
    size: 37020527,
    sha256: '7026d94521e77c9a85daa14a24a5b255cb27fce9455de2bb4d1c92a3ff2cd3e6',
    packedSize: 31313496,
    packedSha256: '8c24de3262e4615cb0734a32be7ebf9e48eaddf60d9a9bfd4f95d16bb0691a78'
  },
  {
    name: 'uz',
    languages: { 'uz-Latn': 'Uzbek (Latin)', 'uz-Latin-Russian': 'Uzbek (mixed with Russian)', 'uz-Cyrl': 'Uzbek (Cyrillic)' },
    parameters: 70,
    size: 39151265,
    sha256: '1d792a998e99f902e9fb5222efcbf9c0672bcd933f7b547f796dc5e29586058a',
    packedSize: 34192838,
    packedSha256: '28593eb4d94907077162a508c3953913e25ee1ae7e1c49888812e86e4a955546'
  },
  {
    name: 'kk-ky',
    languages: { kk: 'Kazakh', ky: 'Kyrgyz' },
    parameters: 69,
    size: 42249763,
    sha256: '10a4794ec58ad81a25be9e41e15c06f7a0e8fb567091730cdf69309a50a094fd',
    packedSize: 37766858,
    packedSha256: '9af0bc3bb49824d7c5e02a9f81118b19d5d8984af75479a8ab18e8e0ccc7bd12'
  },
  {
    name: 'tg',
    languages: { tg: 'Tajik' },
    parameters: 67,
    size: 41182427,
    sha256: '1b08f1e609a6d5f92e7f1e38ef9177318736edba49846278df07078a0ae0fd21',
    packedSize: 36742394,
    packedSha256: '362f72d70df36b7c7dfeb78b440165d2c3035468dcb39eed0997aa371ebe2f69'
  },
  {
    name: 'tk',
    languages: { tk: 'Turkmen' },
    parameters: 67,
    size: 41178490,
    sha256: '949368e54cf9627e7efb169359b4efbc371a05f72db30a0065d5cb939d579fac',
    packedSize: 36778359,
    packedSha256: '17c8a03f92f6a80f3d20536fea81b685b8fe801f7b2226c767cf0f27fb27c967'
  },
  {
    name: 'mn',
    languages: { mn: 'Mongolian' },
    parameters: 67,
    size: 41184009,
    sha256: '499b413f1e53cedb90c535c62ed024622130e67bfe0762fcf4b8a075b583d32d',
    packedSize: 36715471,
    packedSha256: '4ad0c074a4996f2e7de27a96504b5967fb53dc218b1c701c7c7b34d87f50f295'
  },
  {
    name: 'tt-ba',
    languages: { tt: 'Tatar', ba: 'Bashkir' },
    parameters: 69,
    size: 42248672,
    sha256: 'ec7282b816c9a8f2086b3ca97ee88a585f14b576c27fed3679b79039700b326c',
    packedSize: 37754681,
    packedSha256: '3417ec872ce7cd9fff0935534a01d788d05b66d5c3e1b6c84f2b46d020442052'
  },
  {
    name: 'ka-hy',
    languages: { ka: 'Georgian', hy: 'Armenian' },
    parameters: 67,
    size: 41183471,
    sha256: '597b4283e5d0656afa6442e6e01d080370b4706e089fc518c429cc75a971d2df',
    packedSize: 36813389,
    packedSha256: '28977ea8f4dae34968e1bc8f717dc8c34773fdbad97e5991c4fa369e22e5d73b'
  }
]
