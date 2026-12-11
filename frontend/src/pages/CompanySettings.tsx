import { useCallback, useEffect, useRef, useState, type ChangeEvent, type FormEvent } from 'react';
import { ImageOff, Save, Trash2, Upload } from 'lucide-react';
import { toast } from 'sonner';
import { companySettingsService, type CompanySettings, type TypeActivite } from '../services/api';
import { getErrorMessage } from '@/utils/errors';
import { PageShell } from '@/components/ui/page-shell';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Textarea } from '@/components/ui/textarea';
import { MoneyInput } from '@/components/ui/money-input';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Checkbox } from '@/components/ui/checkbox';
import { ChoiceGroup } from '@/components/ui/choice-chips';
import { QueryState } from '@/components/ui/query-state';
import { FormSkeleton } from '@/components/ui/skeleton';
import { Spinner } from '@/components/ui/loading';
import { FieldError, fieldErrorProps } from '@/components/ui/field-error';
import { RequiredMark } from '@/components/ui/required-mark';
import { useConfirm } from '@/components/ui/confirm-dialog';
import { MODULES, CATEGORIES_MODULES } from '@/config/modules';
import { useModules } from '@/lib/ModulesContext';
import { useAuth } from '@/lib/AuthContext';
import { SauvegardeStatus } from '@/components/SauvegardeStatus';
import { PROFILS_ACTIVITE, differeDuProfil, modulesDuProfil, profilActivite } from '@/config/profilsActivite';

type TextKey = 'nom' | 'telephone' | 'email' | 'site_web' | 'nif' | 'rc' | 'ai' | 'cb';

/** Les seuls formats que les PDF savent imprimer : un logo GIF y disparaissait sans un mot. */
const FORMATS_LOGO = ['image/png', 'image/jpeg'];
/**
 * Le logo part en base64 et le serveur le refuse au-delà de 2 097 152
 * caractères (`companySettingsSchema.logo_url`) : une image d'environ 1,5 Mo.
 */
const LOGO_MAX_CARACTERES = 2 * 1024 * 1024;
const LOGO_MAX_OCTETS = Math.floor((LOGO_MAX_CARACTERES * 3) / 4);
const LOGO_TROP_LOURD = 'L’image dépasse 1,5 Mo : choisissez un fichier plus léger.';
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

/**
 * Libellés de devise proposés : trois écritures du franc CFA (XOF). Les ventes
 * sont calculées en francs entiers (lot 03-B) : un autre libellé, saisi
 * librement, imprimait une devise fausse devant des montants en francs.
 */
const DEVISES = ['FCFA', 'F CFA', 'XOF'] as const;

/** Devise enregistrée hors de la liste (ancienne saisie libre) : montrée telle quelle, jamais remplacée sans geste. */
function deviseHorsListe(devise: string): string | null {
  return devise && !(DEVISES as readonly string[]).includes(devise) ? devise : null;
}

const INITIAL: CompanySettings = {
  id: 1,
  nom: '',
  adresse: '',
  telephone: '',
  email: '',
  site_web: '',
  nif: '',
  rc: '',
  ai: '',
  cb: '',
  devise: 'FCFA',
  // Aucun logo imposé : celui livré avec le programme n'est la marque d'aucun client.
  logo_url: null,
  taux_conversion: 1,
  modules_desactives: [],
  type_activite: 'general',
  ticket_message: null,
  plafond_sortie_caisse: 25000,
};

const TICKET_MESSAGE_MAX = 300;

export default function CompanySettingsPage() {
  // Lot 08-B : seul l'administrateur change le plafond des sorties de caisse.
  const { hasRole } = useAuth();
  const plafondModifiable = hasRole('admin');
  const { rafraichir: rafraichirModules } = useModules();
  // L'état des sauvegardes est réservé à l'admin (l'API le refuse au gérant).
  const estAdmin = hasRole('admin');
  const confirm = useConfirm();
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<unknown>(null);
  const [saving, setSaving] = useState(false);
  const [dirty, setDirty] = useState(false);
  const [settings, setSettings] = useState<CompanySettings>(INITIAL);
  // Devise enregistrée hors de la liste, proposée en plus tant qu'elle l'est.
  const [deviseHeritee, setDeviseHeritee] = useState<string | null>(null);
  const [errors, setErrors] = useState<Partial<Record<'nom' | 'email' | 'devise', string>>>({});
  const fileInput = useRef<HTMLInputElement>(null);

  /** Paramètres lus ou enregistrés : la devise est comparée sans ses espaces (l'enregistrement les retire). */
  const appliquerParametres = useCallback((data: CompanySettings) => {
    const devise = String(data.devise ?? '').trim();
    setSettings({ ...INITIAL, ...data, devise });
    setDeviseHeritee(deviseHorsListe(devise));
  }, []);

  const loadSettings = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const data = await companySettingsService.get(true);
      appliquerParametres(data);
      setDirty(false);
    } catch (err) {
      setError(err);
    } finally {
      setLoading(false);
    }
  }, [appliquerParametres]);

  useEffect(() => {
    void loadSettings();
  }, [loadSettings]);

  // Avertir en cas de modifications non enregistrées (fermeture ou rechargement de l'onglet).
  useEffect(() => {
    if (!dirty) return;
    const handler = (e: BeforeUnloadEvent) => {
      e.preventDefault();
      e.returnValue = '';
    };
    window.addEventListener('beforeunload', handler);
    return () => window.removeEventListener('beforeunload', handler);
  }, [dirty]);

  const updateSettings = (patch: Partial<CompanySettings>) => {
    setSettings((prev) => ({ ...prev, ...patch }));
    setDirty(true);
  };

  const handleLogoChange = (e: ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    // `accept` n'est qu'une suggestion au sélecteur de fichiers : le format se vérifie ici.
    if (!FORMATS_LOGO.includes(file.type)) {
      toast.error(
        file.type === 'image/gif'
          ? 'Un logo GIF n’apparaît pas sur les documents PDF : choisissez une image PNG ou JPEG.'
          : 'Ce format d’image n’est pas pris en charge : choisissez une image PNG ou JPEG.'
      );
      return;
    }
    if (file.size > LOGO_MAX_OCTETS) {
      toast.error(LOGO_TROP_LOURD);
      return;
    }
    const reader = new FileReader();
    reader.onload = (event) => {
      const result = event.target?.result;
      if (typeof result !== 'string') return;
      if (result.length > LOGO_MAX_CARACTERES) {
        toast.error(LOGO_TROP_LOURD);
        return;
      }
      updateSettings({ logo_url: result });
    };
    reader.onerror = () => toast.error('Impossible de lire cette image. Choisissez un autre fichier.');
    reader.readAsDataURL(file);
  };

  const removeLogo = async () => {
    if (
      !(await confirm({
        title: 'Retirer le logo ?',
        description: 'Le logo disparaîtra des documents imprimés et du menu dès l’enregistrement des paramètres.',
        confirmLabel: 'Retirer le logo',
        destructive: true,
      }))
    )
      return;
    updateSettings({ logo_url: '' });
  };

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault();
    const next: typeof errors = {};
    if (!settings.nom?.trim()) next.nom = 'Saisissez le nom de l’entreprise.';
    if (settings.email?.trim() && !EMAIL_RE.test(settings.email.trim())) {
      next.email = 'Saisissez une adresse e-mail valide (ex. : contact@entreprise.ci).';
    }
    // Une devise vide ne peut venir que d'une base ancienne : on demande un choix.
    if (!settings.devise?.trim()) next.devise = 'Choisissez la devise imprimée sur vos documents.';
    setErrors(next);
    const first = (['nom', 'email', 'devise'] as const).find((k) => next[k]);
    if (first) {
      requestAnimationFrame(() => {
        const cible =
          first === 'devise'
            ? document.querySelector<HTMLElement>('#devise [role="radio"]')
            : document.getElementById(first);
        cible?.focus();
      });
      return;
    }

    setSaving(true);
    try {
      const updated = await companySettingsService.update({
        ...settings,
        nom: settings.nom.trim(),
        devise: settings.devise.trim(),
      });
      appliquerParametres(updated);
      setDirty(false);
      // Le menu et les gardes de route lisent ce contexte : sans rafraîchissement,
      // un module réactivé resterait invisible jusqu'au prochain rechargement.
      await rafraichirModules();
      toast.success('Paramètres de l’entreprise enregistrés');
    } catch (err) {
      toast.error(getErrorMessage(err, 'Impossible d’enregistrer les paramètres. Réessayez.'));
    } finally {
      setSaving(false);
    }
  };

  /** Préréglage du profil : remplace les modules masqués (enregistré avec le reste). */
  const appliquerProfil = () => {
    updateSettings({ modules_desactives: modulesDuProfil(settings.type_activite) });
    toast.info(`Modules du profil « ${profilActivite(settings.type_activite).label} » cochés. Enregistrez pour les appliquer.`);
  };

  /** Bascule un module dans la liste d'exclusion enregistrée avec les paramètres. */
  const toggleModule = (key: string) => {
    const actuels = settings.modules_desactives || [];
    updateSettings({
      modules_desactives: actuels.includes(key) ? actuels.filter((k) => k !== key) : [...actuels, key],
    });
  };

  const field = (
    label: string,
    key: TextKey,
    options: { placeholder?: string; type?: string; inputMode?: 'tel' | 'email' | 'url'; autoComplete?: string; required?: boolean; help?: string } = {}
  ) => {
    const error = key === 'nom' || key === 'email' ? errors[key] : undefined;
    const helpId = options.help ? `${key}-help` : undefined;
    const errProps = fieldErrorProps(key, error);
    return (
      <div className="space-y-1.5">
        <Label htmlFor={key}>
          {label}
          {options.required && <RequiredMark />}
        </Label>
        <Input
          id={key}
          type={options.type}
          inputMode={options.inputMode}
          autoComplete={options.autoComplete}
          value={settings[key] ?? ''}
          onChange={(e) => {
            updateSettings({ [key]: e.target.value });
            if (error) setErrors((p) => ({ ...p, [key]: undefined }));
          }}
          placeholder={options.placeholder}
          aria-invalid={errProps['aria-invalid']}
          aria-describedby={[helpId, errProps['aria-describedby']].filter(Boolean).join(' ') || undefined}
        />
        {options.help && (
          <p id={helpId} className="text-xs text-muted-foreground">
            {options.help}
          </p>
        )}
        <FieldError id={key}>{error}</FieldError>
      </div>
    );
  };

  const hasLogo = !!settings.logo_url;
  const deviseHorsListeChoisie = deviseHeritee !== null && settings.devise === deviseHeritee;
  // Un GIF enregistré avant ce contrôle : il s'affiche à l'écran mais pas sur les PDF.
  const logoGif = /^data:image\/gif[;,]/i.test(settings.logo_url ?? '');

  return (
    <PageShell
      title="Paramètres de l’entreprise"
      description="Identité imprimée sur vos documents, activité et modules affichés dans le menu"
      width="narrow"
    >
      {estAdmin && <SauvegardeStatus />}
      <QueryState
        loading={loading}
        error={error}
        onRetry={() => void loadSettings()}
        errorTitle="Impossible de charger les paramètres de l’entreprise"
        skeleton={<FormSkeleton fields={6} />}
      >
        {/* La barre d’enregistrement collée en bas masquait le champ qui reçoit le focus
            (WCAG 2.4.11, A11Y-G02) : chaque contrôle garde sous lui la hauteur de la barre
            (deux lignes sur téléphone) quand le navigateur le fait défiler. */}
        <form
          onSubmit={handleSubmit}
          noValidate
          className="space-y-4 sm:space-y-6 [&_a]:scroll-mb-28 [&_button]:scroll-mb-28 [&_input]:scroll-mb-28 [&_textarea]:scroll-mb-28"
        >
          <Card>
            <CardHeader>
              <CardTitle>Identité de l’entreprise</CardTitle>
              <CardDescription>Nom et coordonnées imprimés en tête de vos factures, devis et bons de livraison</CardDescription>
            </CardHeader>
            <CardContent className="space-y-4">
              {/* Exemples sans lieu : l'instance peut servir une boutique de n'importe quelle ville. */}
              {field('Nom de l’entreprise', 'nom', { placeholder: 'Ex. : Boutique Centrale', autoComplete: 'organization', required: true })}
              <div className="space-y-1.5">
                <Label htmlFor="adresse">Adresse</Label>
                <Textarea
                  id="adresse"
                  value={settings.adresse ?? ''}
                  onChange={(e) => updateSettings({ adresse: e.target.value })}
                  placeholder="Ex. : Rue du Commerce, quartier, ville"
                  rows={3}
                  autoComplete="street-address"
                />
              </div>
              <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
                {field('Téléphone', 'telephone', { placeholder: 'Ex. : +225 07 00 00 00 00', type: 'tel', inputMode: 'tel', autoComplete: 'tel' })}
                {field('Adresse e-mail', 'email', {
                  placeholder: 'Ex. : contact@entreprise.ci',
                  type: 'email',
                  inputMode: 'email',
                  autoComplete: 'email',
                })}
              </div>
              {field('Site web', 'site_web', { placeholder: 'Ex. : www.entreprise.ci', inputMode: 'url', autoComplete: 'url' })}
            </CardContent>
          </Card>

          <Card>
            <CardHeader>
              <CardTitle>Identifiants fiscaux et bancaires</CardTitle>
              <CardDescription>Repris en pied de page de vos documents</CardDescription>
            </CardHeader>
            <CardContent className="grid grid-cols-1 gap-4 sm:grid-cols-2">
              {field('NIF', 'nif')}
              {field('RCCM', 'rc')}
              {field('AI', 'ai')}
              {field('Compte bancaire', 'cb')}
            </CardContent>
          </Card>

          <Card>
            <CardHeader>
              <CardTitle>Documents</CardTitle>
              <CardDescription>Devise et logo imprimés sur vos documents</CardDescription>
            </CardHeader>
            <CardContent className="space-y-6">
              {/* Un choix parmi les écritures du franc CFA, plus de saisie libre ;
                  une devise enregistrée hors de la liste reste affichée et choisie. */}
              <div id="devise" className="space-y-1.5">
                <ChoiceGroup<string>
                  label="Devise"
                  value={settings.devise}
                  onValueChange={(devise) => {
                    updateSettings({ devise });
                    if (errors.devise) setErrors((p) => ({ ...p, devise: undefined }));
                  }}
                  options={[
                    ...DEVISES.map((d) => ({ value: d, label: d })),
                    ...(deviseHeritee ? [{ value: deviseHeritee, label: `${deviseHeritee} (actuelle)` }] : []),
                  ]}
                  size="touch"
                  aria-describedby={
                    [
                      'devise-help',
                      (deviseHorsListeChoisie || settings.devise === 'XOF') && 'devise-note',
                      errors.devise && 'devise-error',
                    ]
                      .filter(Boolean)
                      .join(' ')
                  }
                />
                <p id="devise-help" className="text-xs text-muted-foreground">
                  Libellé imprimé après les montants de vos documents et tickets de caisse
                </p>
                {deviseHorsListeChoisie ? (
                  <p id="devise-note" className="text-xs text-warning-700">
                    La devise enregistrée, «&nbsp;{settings.devise}&nbsp;», ne correspond pas à vos ventes, calculées en
                    francs CFA : choisissez FCFA, F&nbsp;CFA ou XOF
                  </p>
                ) : (
                  // « XOF » n'est jamais affiché à l'écran (brief §4) : seuls les PDF du serveur l'impriment.
                  settings.devise === 'XOF' && (
                    <p id="devise-note" className="text-xs text-muted-foreground">
                      Les PDF impriment «&nbsp;XOF&nbsp;» ; l’écran, l’aperçu avant impression et le ticket de caisse
                      affichent «&nbsp;FCFA&nbsp;»
                    </p>
                  )
                )}
                <FieldError id="devise">{errors.devise}</FieldError>
              </div>

              <div className="space-y-1.5 border-t pt-4">
                <Label htmlFor="ticket_message">Message du ticket de caisse</Label>
                <Textarea
                  id="ticket_message"
                  value={settings.ticket_message ?? ''}
                  onChange={(e) => updateSettings({ ticket_message: e.target.value })}
                  placeholder="Ex. : Merci de votre visite. Échange sous 7 jours avec ce ticket."
                  rows={2}
                  maxLength={TICKET_MESSAGE_MAX}
                  aria-describedby="ticket_message-help"
                />
                <p id="ticket_message-help" className="text-xs text-muted-foreground">
                  Imprimé en bas du ticket 80 mm de la vente comptoir. {(settings.ticket_message ?? '').length}/
                  {TICKET_MESSAGE_MAX} caractères
                </p>
              </div>

              <div className="space-y-1.5 border-t pt-4">
                <Label htmlFor="plafond_sortie_caisse">Plafond d’une sortie de caisse sans le gérant</Label>
                <MoneyInput
                  id="plafond_sortie_caisse"
                  value={settings.plafond_sortie_caisse === undefined || settings.plafond_sortie_caisse === null ? '' : String(Math.round(Number(settings.plafond_sortie_caisse)))}
                  onChange={(v) => updateSettings({ plafond_sortie_caisse: v === '' ? 0 : Number(v) })}
                  className="max-w-xs"
                  disabled={!plafondModifiable}
                  aria-describedby="plafond_sortie_caisse-help"
                />
                <p id="plafond_sortie_caisse-help" className="text-xs text-muted-foreground">
                  Au-delà, un caissier ou un vendeur ne peut pas sortir d’argent du tiroir : le gérant s’en charge
                  {!plafondModifiable && '. Seul l’administrateur le change'}
                </p>
              </div>

              <div className="space-y-2 border-t pt-4">
                <p className="text-sm font-medium" id="logo-label">
                  Logo de l’entreprise
                </p>
                <div className="flex flex-col gap-4 sm:flex-row sm:items-center">
                  {/* Rayons concentriques : cadre rounded-xl (12 px) − marge p-1 (4 px) = image rounded-lg (8 px). */}
                  <div className="flex h-24 w-24 shrink-0 items-center justify-center rounded-xl border bg-muted p-1">
                    {hasLogo ? (
                      <img
                        src={settings.logo_url ?? ''}
                        alt="Aperçu du logo"
                        className="h-full w-full rounded-lg object-contain outline outline-1 -outline-offset-1 outline-[hsl(var(--foreground)/0.08)]"
                      />
                    ) : (
                      <span className="flex flex-col items-center gap-1 text-center text-xs text-muted-foreground">
                        <ImageOff className="h-5 w-5" aria-hidden="true" />
                        Aucun logo
                      </span>
                    )}
                  </div>
                  <div className="space-y-2">
                    <input
                      ref={fileInput}
                      type="file"
                      id="logo-upload"
                      accept={FORMATS_LOGO.join(',')}
                      onChange={handleLogoChange}
                      className="hidden"
                    />
                    <div className="flex flex-wrap gap-2">
                      <Button
                        type="button"
                        variant="outline"
                        className="gap-2"
                        onClick={() => fileInput.current?.click()}
                        aria-describedby={logoGif ? 'logo-help logo-gif' : 'logo-help'}
                      >
                        <Upload className="h-4 w-4" aria-hidden="true" />
                        {hasLogo ? 'Remplacer le logo' : 'Choisir une image'}
                      </Button>
                      {hasLogo && (
                        <Button type="button" variant="ghost" className="gap-2" onClick={() => void removeLogo()}>
                          <Trash2 className="h-4 w-4" aria-hidden="true" /> Retirer le logo
                        </Button>
                      )}
                    </div>
                    <p id="logo-help" className="text-xs text-muted-foreground">
                      PNG ou JPEG, 1,5 Mo au maximum
                    </p>
                    {logoGif && (
                      <p id="logo-gif" className="text-xs text-warning-700">
                        Ce logo GIF n’apparaît pas sur vos documents PDF : remplacez-le par une image PNG ou JPEG
                      </p>
                    )}
                  </div>
                </div>
              </div>
            </CardContent>
          </Card>

          <Card>
            <CardHeader>
              <CardTitle>Activité</CardTitle>
              <CardDescription>
                Votre métier propose les modules utiles et l’écran de vente à ouvrir en premier. Il ne modifie aucune
                donnée.
              </CardDescription>
            </CardHeader>
            <CardContent className="space-y-4">
              <fieldset>
                <legend className="sr-only">Type d’activité</legend>
                <div className="grid gap-x-2 gap-y-1 sm:grid-cols-2">
                  {PROFILS_ACTIVITE.map((p) => (
                    <label
                      key={p.value}
                      htmlFor={`activite-${p.value}`}
                      className="flex cursor-pointer items-start gap-3 rounded-md p-2 hover:bg-accent"
                    >
                      <input
                        type="radio"
                        id={`activite-${p.value}`}
                        name="type_activite"
                        value={p.value}
                        checked={settings.type_activite === p.value}
                        onChange={() => updateSettings({ type_activite: p.value as TypeActivite })}
                        aria-describedby={`activite-${p.value}-desc`}
                        className="mt-1 h-4 w-4 shrink-0 accent-primary"
                      />
                      <span className="min-w-0">
                        <span className="block text-sm font-medium">{p.label}</span>
                        <span id={`activite-${p.value}-desc`} className="block text-xs text-muted-foreground">
                          {p.description}
                        </span>
                      </span>
                    </label>
                  ))}
                </div>
              </fieldset>
              {differeDuProfil(settings.type_activite, settings.modules_desactives || []) && (
                <div className="flex flex-col gap-2 rounded-md bg-muted/50 p-3 sm:flex-row sm:items-center sm:justify-between">
                  <p className="text-sm text-muted-foreground">
                    Les modules cochés plus bas ne suivent pas le préréglage de ce profil
                  </p>
                  <Button type="button" variant="outline" size="sm" onClick={appliquerProfil}>
                    Appliquer les modules du profil
                  </Button>
                </div>
              )}
            </CardContent>
          </Card>

          <Card>
            <CardHeader>
              <CardTitle>Modules du programme</CardTitle>
              <CardDescription>
                Décochez ce que vous n’utilisez pas : ces écrans disparaissent du menu. Les données déjà enregistrées ne
                sont pas supprimées et réapparaissent si vous réactivez le module.
              </CardDescription>
            </CardHeader>
            <CardContent className="space-y-5">
              {CATEGORIES_MODULES.map((categorie) => {
                const modules = MODULES.filter((m) => m.categorie === categorie);
                if (modules.length === 0) return null;
                return (
                  <fieldset key={categorie}>
                    <legend className="mb-2 text-sm font-medium">{categorie}</legend>
                    {/* Lignes sans cadre : 28 cases encadrées faisaient 28 cartes. */}
                    <div className="grid gap-x-2 gap-y-1 sm:grid-cols-2">
                      {modules.map((m) => {
                        const actif = !(settings.modules_desactives || []).includes(m.key);
                        return (
                          <label
                            key={m.key}
                            htmlFor={`module-${m.key}`}
                            className={`flex items-start gap-3 rounded-md p-2 ${
                              m.verrouille ? 'cursor-not-allowed' : 'cursor-pointer hover:bg-accent'
                            }`}
                          >
                            <Checkbox
                              id={`module-${m.key}`}
                              checked={actif}
                              disabled={m.verrouille}
                              onChange={() => toggleModule(m.key)}
                              aria-describedby={`module-${m.key}-desc`}
                              className="mt-0.5"
                            />
                            <span className="min-w-0">
                              <span className="block text-sm font-medium">
                                {m.label}
                                {m.verrouille && (
                                  <span className="font-normal text-muted-foreground"> · toujours actif</span>
                                )}
                              </span>
                              <span id={`module-${m.key}-desc`} className="block text-xs text-muted-foreground">
                                {m.description}
                              </span>
                            </span>
                          </label>
                        );
                      })}
                    </div>
                  </fieldset>
                );
              })}
            </CardContent>
          </Card>

          {/* Barre d'enregistrement toujours visible : le bouton n'est plus à 3 000 px du premier champ. */}
          <div className="sticky bottom-0 z-10 -mx-4 flex flex-wrap items-center justify-between gap-3 border-t bg-background px-4 py-3 sm:-mx-6 sm:px-6">
            <p role="status" className="text-sm text-muted-foreground">
              {dirty ? 'Modifications non enregistrées' : 'Tous les paramètres sont enregistrés'}
            </p>
            <Button type="submit" size="touch" disabled={saving} className="gap-2">
              {saving ? <Spinner /> : <Save className="h-4 w-4" aria-hidden="true" />}
              {saving ? 'Enregistrement…' : 'Enregistrer les paramètres'}
            </Button>
          </div>
        </form>
      </QueryState>
    </PageShell>
  );
}
