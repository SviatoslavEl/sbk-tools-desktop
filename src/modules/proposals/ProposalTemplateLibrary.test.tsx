import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { ProposalTemplateLibrary } from './ProposalTemplateLibrary';
import { STARTER_APPEARANCES } from './starterForms';
import { getProposalDesign, starterDesignImage } from './starterDesigns';
import type { ProposalTemplateData } from './types';

function catalog(versions: ProposalTemplateData[] = [], canWrite = true) {
  return renderToStaticMarkup(<ProposalTemplateLibrary versions={versions} companies={[]} loading={false}
    canWrite={canWrite} onUse={vi.fn()} onSave={vi.fn()} onClose={vi.fn()} />);
}

describe('Библиотека шаблонов КП', () => {
  it('показывает фирменные бланки с логотипами и без пустой секции', () => {
    const html = catalog();
    expect(html).toContain('aria-label="Поиск шаблонов"');
    expect(html).not.toContain('Сохранённые шаблоны');
    expect(html).not.toMatch(/Страйв|Теслател|teslatel|strive/i);
    expect(html.match(/>Создать КП</g)).toHaveLength(STARTER_APPEARANCES.length);
    expect(html.match(/>Взять за основу</g)).toHaveLength(STARTER_APPEARANCES.length);
    for (const template of STARTER_APPEARANCES) {
      expect(html).toContain(template.name);
      expect(html).toContain('src="' + starterDesignImage(getProposalDesign(template.id)?.logo) + '"');
    }
  });

  it('оставляет по одной строке на семью шаблонов и сохраняет доступ к прежним редакциям', () => {
    const version = (version: number): ProposalTemplateData => ({ ...STARTER_APPEARANCES[0], kind: 'template',
      familyId: 'company-test', id: 'template-' + version, version, name: 'Редакция ' + version });
    const html = catalog([version(1), version(3), version(2)], false);
    expect(html.match(/proposal-saved-template/g)).toHaveLength(1);
    expect(html).toContain('aria-label="Редакция 3"');
    expect(html.indexOf('Редакция 2 · редакция 2')).toBeLessThan(html.indexOf('Редакция 1 · редакция 1'));
    expect(html).toContain('Открыть шаблон');
    expect(html.match(/>Создать КП</g)).toHaveLength(STARTER_APPEARANCES.length + 1);
    expect(html).not.toMatch(/Новый шаблон|Взять за основу|Редактировать|Копировать/);
  });
});
