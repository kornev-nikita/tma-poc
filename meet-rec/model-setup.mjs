import { modelIsReady, prepareModel, supportsLocalModel } from './model-storage.mjs';

if (supportsLocalModel()) {
  const section = document.querySelector('#localModel');
  const button = document.querySelector('#localModelLoad');
  const status = document.querySelector('#localModelStatus');
  const imports = document.querySelector('#localImportActions');
  let loading = false;
  let checking = false;
  let preparation;

  function showReady(ready) {
    status.textContent = ready ? 'Модель сохранена на iPad' : 'Загрузи модель один раз · около 421 МБ';
    button.textContent = 'Загрузить модель для расшифровки';
    button.hidden = ready;
    imports.hidden = !ready;
  }

  function showStorageError() {
    status.textContent = 'Safari ограничил доступ к хранилищу модели';
    button.hidden = true;
    imports.hidden = true;
  }

  async function refresh() {
    if (loading || checking) return;
    checking = true;
    try {
      showReady(await modelIsReady());
    } catch {
      showStorageError();
    } finally {
      checking = false;
      section.hidden = false;
    }
  }

  function ensureModel(showProgress = () => {}) {
    if (preparation) return preparation;
    loading = button.disabled = true;
    preparation = (async () => {
      if (!await modelIsReady()) {
        await prepareModel((index, count) => {
          status.textContent = 'Загружаю файл модели ' + index + ' из ' + count;
          showProgress(index, count);
        });
      }
      if (!await modelIsReady()) throw new Error('В Safari сохранены не все файлы модели');
      showReady(true);
    })().catch(error => {
      button.textContent = 'Повторить загрузку модели';
      status.textContent = error.name === 'QuotaExceededError' ?
        'В хранилище Safari не хватило места для модели' :
        (error.message || 'Загрузка модели прервалась');
      throw error;
    }).finally(() => {
      loading = button.disabled = false;
      preparation = undefined;
    });
    return preparation;
  }
  button.addEventListener('click', () => void ensureModel().catch(() => {}));

  window.addEventListener('pageshow', event => { if (event.persisted) void refresh(); });
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') void refresh();
  });
  void refresh();
  void import('./ipad-import.mjs?v=20261211-archive').then(({ mountImport }) => mountImport(section, ensureModel)).catch(() => {
    imports.hidden = true;
    section.querySelector('#localAudioStatus').textContent = 'Не удалось открыть импорт аудио. Обнови страницу';
  });
}
