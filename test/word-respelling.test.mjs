import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {
  buildRespellingDisplay,
  filterRespellingGuide,
  ipaToRespelling,
  ipaToSyllables,
  RESPELLING_GUIDE,
} from '../src/shared/respelling.js'
import { createSettingsService, normalizePhoneticMode, PHONETIC_MODES } from '../src/features/settings/service.js'

test('ipaToRespelling converts representative UK & US words in Pinyin-style accurately', () => {
  const cases = [
    ['atlantic', 'ætˈlæntɪk', 'at-LAN-tik', 'ətˈlænɪk', 'et-LA-nik'],
    ['accommodate', 'ɐkˈɒmədˌeɪt', 'e-KO-me-deit', 'əˈkɑməˌdeɪt', 'e-KA-me-deit'],
    ['schedule', 'ʃˈɛdjuːl', 'SHE-dyul', 'ˈskɛdʒul', 'SKE-jul'],
    ['epitome', 'ɪpˈɪtəmˌi', 'i-PI-te-mi', 'ɪˈpɪtəmi', 'i-PI-te-mi'],
    ['subtle', 'sˈʌtəl', 'SA-tel', 'ˈsətəl', 'SA-tel'],
    ['colonel', 'kˈɜːnəl', 'KER-nel', 'ˈkɝnəl', 'KER-nel'],
    ['chaos', 'kˈeɪɒs', 'KEI-os', 'ˈkeɪɑs', 'KEI-as'],
    ['queue', 'kjˈuː', 'kyu', 'ˈkju', 'kyu'],
    ['debris', 'dˈɛbriː', 'DE-bri', 'dəˈbri', 'de-BRI'],
    ['cache', 'kˈæʃ', 'kash', 'ˈkæʃ', 'kash'],
    ['niche', 'nˈiːʃ', 'nish', 'ˈnɪtʃ', 'nich'],
    ['algorithm', 'ˈælgərˌɪθəm', 'AL-ge-ri-them', 'ˈælgɝˌɪðəm', 'AL-ger-i-them'],
    ['prerequisite', 'prˌiːrˈɛkwɪsˌɪt', 'pri-RE-kwi-sit', 'priˈrɛkwəzət', 'pri-RE-kwe-zet'],
    ['ubiquitous', 'juːbˈɪkwɪtəs', 'yu-BI-kwi-tes', 'juˈbɪkwɪtəs', 'yu-BI-kwi-tes'],
    ['water', 'wˈɔːtɐ', 'WO-te', 'ˈwɔtɝ', 'WO-ter'],
    ['computer', 'kəmpjˈuːtɐ', 'kem-PYU-te', 'kəmˈpjutɝ', 'kem-PYU-ter'],
    ['comfortable', 'kˈʌmftəbəl', 'KAMF-te-bel', 'ˈkəmfɝtəbəl', 'KAM-fer-te-bel'],
    ['architecture', 'ˈɑːkɪtˌɛktʃɐ', 'A-ki-tek-che', 'ˈɑrkəˌtɛktʃɝ', 'AR-ke-tek-cher'],
    ['psychology', 'saɪkˈɒlədʒi', 'sai-KO-le-ji', 'saɪˈkɑlədʒi', 'sai-KA-le-ji'],
    ['choir', 'kwˈaɪə', 'KWAI-e', 'ˈkwaɪɝ', 'KWAI-er'],
    ['genre', 'ʒˈɒnrɐ', 'ZHON-re', 'ˈʒɑnrə', 'ZHAN-re'],
    ['measure', 'mˈɛʒɐ', 'ME-zhe', 'ˈmɛʒɝ', 'ME-zher'],
    ['vision', 'vˈɪʒən', 'VI-zhen', 'ˈvɪʒən', 'VI-zhen'],
    ['judge', 'dʒˈʌdʒ', 'jaj', 'ˈdʒədʒ', 'jaj'],
    ['church', 'tʃˈɜːtʃ', 'cherch', 'ˈtʃɝtʃ', 'cherch'],
    ['shoe', 'ʃˈuː', 'shu', 'ˈʃu', 'shu'],
    ['through', 'θrˈuː', 'thru', 'ˈθru', 'thru'],
    ['tough', 'tˈʌf', 'taf', 'ˈtəf', 'taf'],
    ['though', 'ðˈəʊ', 'thou', 'ˈðoʊ', 'thou'],
    ['author', 'ˈɔːθɐ', 'O-the', 'ˈɔθɝ', 'O-ther'],
    ['hour', 'ˈaʊə', 'AO-e', 'ˈaʊɝ', 'AO-er'],
    ['fire', 'fˈaɪə', 'FAI-e', 'ˈfaɪɝ', 'FAI-er'],
    ['power', 'pˈaʊɐ', 'PAO-e', 'ˈpaʊɝ', 'PAO-er'],
    ['here', 'hˈiə', 'hier', 'ˈhir', 'hier'],
    ['care', 'kˈeə', 'kair', 'ˈkɛr', 'kair'],
    ['more', 'mˈɔː', 'mo', 'ˈmɔr', 'mor'],
    ['car', 'kˈɑː', 'ka', 'ˈkɑr', 'kar'],
    ['bird', 'bˈɜːd', 'berd', 'ˈbɝd', 'berd'],
    ['early', 'ˈɜːli', 'ER-li', 'ˈɝli', 'ER-li'],
    ['little', 'lˈɪtəl', 'LI-tel', 'ˈlɪtəl', 'LI-tel'],
    ['mountain', 'mˈaʊntɪn', 'MAON-tin', 'ˈmaʊntən', 'MAON-ten'],
    ['rhythm', 'rˈɪðəm', 'RI-them', 'ˈrɪðəm', 'RI-them'],
    ['nation', 'nˈeɪʃən', 'NEI-shen', 'ˈneɪʃən', 'NEI-shen'],
    ['decision', 'dɪsˈɪʒən', 'di-SI-zhen', 'dɪˈsɪʒən', 'di-SI-zhen'],
    ['education', 'ˌɛdʒuːkˈeɪʃən', 'e-ju-KEI-shen', 'ˌɛdʒəˈkeɪʃən', 'e-je-KEI-shen'],
    ['future', 'fjˈuːtʃɐ', 'FYU-che', 'ˈfjutʃɝ', 'FYU-cher'],
    ['machine', 'məʃˈiːn', 'me-SHIN', 'məˈʃin', 'me-SHIN'],
    ['island', 'ˈaɪlənd', 'AI-lend', 'ˈaɪlənd', 'AI-lend'],
    ['receipt', 'rɪsˈiːt', 'ri-SIT', 'riˈsit', 'ri-SIT'],
    ['debt', 'dˈɛt', 'det', 'ˈdɛt', 'det'],
    ['doubt', 'dˈaʊt', 'daot', 'ˈdaʊt', 'daot'],
    ['February', 'ˈfebrʊərɪ', 'FE-bruer-i', 'ˈfɛbjəˌwɛri', 'FE-bye-we-ri'],
    ['secretary', 'sˈɛkrətrˌi', 'SE-kre-tri', 'ˈsɛkrəˌtɛri', 'SE-kre-te-ri'],
    ['entrepreneur', 'ˌɒntrɪprɪnˈɜː', 'on-tri-pri-NER', 'ˌɑntrəprəˈnɝ', 'an-tre-pre-NER'],
    ['hierarchy', 'hˈaɪərɑːki', 'HAI-e-ra-ki', 'ˈhaɪˌrɑrki', 'HAI-rar-ki'],
    ['paradigm', 'pˈærədˌaɪm', 'PA-re-daim', 'ˈpɛrəˌdaɪm', 'PE-re-daim'],
    ['facade', 'fəsˈɑːd', 'fe-SAD', 'fəˈsɑd', 'fe-SAD'],
    ['naive', 'naɪˈiːv', 'nai-IV', 'ˌnaɪˈiv', 'nai-IV'],
    ['cafe', 'ˈkæfeɪ', 'KA-fei', 'kæˈfeɪ', 'ka-FEI'],
    ['resume', 'rɪˈzjuːm', 'ri-ZYUM', 'ˈrɛzəˌmeɪ', 'RE-ze-mei'],
  ]

  for (const [word, uk, expUk, us, expUs] of cases) {
    assert.equal(ipaToRespelling(uk, { accent: 'uk', word }), expUk, `${word} UK`)
    assert.equal(ipaToRespelling(us, { accent: 'us', word }), expUs, `${word} US`)
  }
})

test('ipaToSyllables handles edge cases, dirty annotations, Greek epsilon, and malformed input', () => {
  assert.equal(ipaToRespelling('(for v.)rɪˈkɔːd', { word: 'record' }), 'ri-KOD')
  assert.equal(ipaToRespelling('ˈædɪkt (for n.)', { word: 'addict' }), 'A-dikt')
  assert.equal(ipaToRespelling('ˈtjuːmə(r)', { word: 'tumor' }), 'TYU-me')
  assert.equal(ipaToRespelling('dɪˈlɪb(ə)rət', { word: 'deliberate' }), 'di-LI-be-ret')
  assert.equal(ipaToRespelling('ɔnˈtεəriəu', { word: 'ontario' }), 'on-TAIR-i-ou')
  assert.equal(ipaToRespelling('faɪn', { word: 'fine' }), 'fain')
  assert.equal(ipaToRespelling('ˈiziˈgoʊɪŋ', { word: 'easygoing' }), 'I-zi-GOU-ing')
  assert.equal(ipaToRespelling('ɪ', { word: 'elicitation' }), '')
  assert.equal(ipaToRespelling('', { word: 'empty' }), '')
  assert.deepEqual(ipaToSyllables(null), [])
  assert.ok(Array.isArray(RESPELLING_GUIDE) && RESPELLING_GUIDE.length >= 10)
})

test('buildRespellingDisplay deduplicates identical UK/US and preserves distinct variants', () => {
  const merged = buildRespellingDisplay({ word: 'subtle', uk: 'sˈʌtəl', us: 'ˈsətəl' })
  assert.equal(merged.kind, 'merged')
  assert.equal(merged.text, 'SA-tel')
  assert.deepEqual(merged.syllables, [
    { text: 'SA', stress: 1 },
    { text: 'tel', stress: 0 },
  ])

  const dual = buildRespellingDisplay({ word: 'schedule', uk: 'ʃˈɛdjuːl', us: 'ˈskɛdʒul' })
  assert.equal(dual.kind, 'dual')
  assert.equal(dual.uk.text, 'SHE-dyul')
  assert.equal(dual.us.text, 'SKE-jul')

  const generic = buildRespellingDisplay({ word: 'alpha', phonetic: 'ˈælfə' })
  assert.equal(generic.kind, 'single')
  assert.equal(generic.tag, '')
  assert.equal(generic.text, 'AL-fe')

  assert.equal(buildRespellingDisplay({ word: 'elicitation', uk: 'ɪ', us: 'ɪ' }), null)
})

test('all 24,120 built-in bank entries convert to clean ASCII respelling without leaked IPA', () => {
  const banks = ['cet4', 'cet6', 'ielts', 'toefl']
  let checked = 0
  for (const name of banks) {
    const file = path.resolve('src/features/word/data', `${name}.json`)
    const data = JSON.parse(fs.readFileSync(file, 'utf8'))
    for (const entry of data.entries) {
      for (const [accent, raw] of [
        ['uk', entry.uk],
        ['us', entry.us],
      ]) {
        if (!raw) continue
        if (entry.word === 'elicitation' && raw === 'ɪ') continue
        const out = ipaToRespelling(raw, { accent, word: entry.word })
        assert.match(out, /^[A-Za-z]+(?:-[A-Za-z]+)*$/, `${name} ${entry.word} (${accent}: ${raw}) -> ${out}`)
        checked += 1
      }
    }
  }
  assert.ok(checked > 47000)
})

test('RESPELLING_GUIDE covers all 39 symbols and filterRespellingGuide ranks matches accurately', () => {
  assert.equal(RESPELLING_GUIDE.length, 39)
  const vowels = RESPELLING_GUIDE.filter((item) => item.group === 'vowel')
  const consonants = RESPELLING_GUIDE.filter((item) => item.group === 'consonant')
  assert.equal(vowels.length, 16)
  assert.equal(consonants.length, 23)
  assert.equal(new Set(RESPELLING_GUIDE.map((item) => item.code)).size, 39)

  assert.equal(filterRespellingGuide('').length, 39)
  const byA = filterRespellingGuide('a')
  assert.equal(byA[0].code, 'a')
  assert.ok(byA.some((item) => item.code === 'ai'))
  assert.ok(byA.some((item) => item.code === 'ao'))
  assert.ok(byA.some((item) => item.code === 'air'))

  const byZh = filterRespellingGuide('咬舌')
  assert.deepEqual(
    byZh.map((item) => item.code),
    ['th'],
  )

  const byRetroflex = filterRespellingGuide('卷舌')
  assert.ok(['er', 'ar', 'or', 'air', 'ier', 'uer', 'r'].every((c) => byRetroflex.some((item) => item.code === c)))

  assert.deepEqual(filterRespellingGuide('zzzznotfound'), [])
})

test('settings service defaults phoneticMode to ipa and persists valid modes', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'eg-phonetic-mode-'))
  try {
    assert.equal(normalizePhoneticMode('invalid'), 'ipa')
    assert.equal(normalizePhoneticMode('BOTH'), 'both')
    assert.equal(normalizePhoneticMode('respelling'), 'respelling')

    const svc = createSettingsService({ dir })
    const initial = svc.get()
    assert.equal(initial.settings.phoneticMode, 'ipa')
    assert.equal(initial.phoneticModes.length, PHONETIC_MODES.length)

    const updated = svc.update({ phoneticMode: 'both' })
    assert.equal(updated.settings.phoneticMode, 'both')

    const svcReloaded = createSettingsService({ dir })
    assert.equal(svcReloaded.get().settings.phoneticMode, 'both')

    const afterBad = svcReloaded.update({ phoneticMode: 'bogus' })
    assert.equal(afterBad.settings.phoneticMode, 'both')
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})
