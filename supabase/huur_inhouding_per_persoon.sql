-- ============================================================
-- KTP Interflex – Woningbeheer: HUUR VIA SALARIS OF MARGE, PER PERSOON
-- Verschilt per medewerker, dus vastgelegd op de huurovereenkomst (niet op de woning):
--   'salaris' = ingehouden op het loon van de medewerker
--   'marge'   = verwerkt in de marge/het tarief richting opdrachtgever
--   NULL      = nog niet vastgelegd
-- Bij een verhuizing neemt huurovereenkomsten_sync() de waarde mee naar de nieuwe regel
-- (zie supabase/huurovereenkomsten.sql, stap 2).
-- ============================================================

-- 1. Kolom op huurovereenkomsten
ALTER TABLE public.huurovereenkomsten ADD COLUMN IF NOT EXISTS huur_inhouding text;
ALTER TABLE public.huurovereenkomsten DROP CONSTRAINT IF EXISTS huurovereenkomsten_huur_inhouding_check;
ALTER TABLE public.huurovereenkomsten ADD CONSTRAINT huurovereenkomsten_huur_inhouding_check
  CHECK (huur_inhouding IS NULL OR huur_inhouding IN ('salaris', 'marge'));

-- 2. huurovereenkomsten_sync(): voer de functie uit supabase/huurovereenkomsten.sql opnieuw uit
--    (kopieert huur_inhouding bij verhuizing).

-- 3. Opruimen: de eerdere kolom op woningniveau (was leeg). Pas uitvoeren NADAT de app-versie
--    zonder woning-keuze live staat.
ALTER TABLE public.woningen DROP CONSTRAINT IF EXISTS woningen_huur_inhouding_check;
ALTER TABLE public.woningen DROP COLUMN IF EXISTS huur_inhouding;
