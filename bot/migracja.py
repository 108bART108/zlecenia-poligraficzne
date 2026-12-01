#!/usr/bin/env python3
"""
Jednorazowe przeniesienie tabeli zleceń do wspólnej bazy z panelem wycen.

KOPIUJE (nie przenosi) dokumenty users/{uid}/app/* z projektu
"zlecenia-poligraficzne" do projektu "panel-wycen-ibprojekt". Stara baza
zostaje nietknięta jako kopia zapasowa.

Konta Firebase są osobne w każdym projekcie, więc ten sam człowiek ma w nich
różne numery (uid). Dopasowujemy je po adresie e-mail: konto w tabeli zleceń
-> konto o tym samym e-mailu w panelu wycen.

Zmienne (sekrety GitHub):
  FIREBASE_SA        — klucz STAREGO projektu (zlecenia-poligraficzne)
  FIREBASE_SA_PANEL  — klucz projektu panelu wycen (panel-wycen-ibprojekt)
  TRYB               — "sprawdz" (domyślnie: tylko pokazuje, co zrobi),
                       "kopiuj" (kopiuje, nie nadpisuje istniejących danych),
                       "nadpisz" (kopiuje także, gdy w panelu już coś jest)
  EMAIL_PANEL        — opcjonalnie: e-mail konta w panelu, gdy w obu projektach
                       logujesz się innym adresem
"""
import os, sys, json
import firebase_admin
from firebase_admin import credentials, firestore, auth

TRYB = (os.environ.get("TRYB") or "sprawdz").strip().lower()
if TRYB not in ("sprawdz", "kopiuj", "nadpisz"):
    sys.exit(f"Nieznany tryb: {TRYB!r} (dozwolone: sprawdz, kopiuj, nadpisz)")

src_app = firebase_admin.initialize_app(credentials.Certificate(json.loads(os.environ["FIREBASE_SA"])), name="stara")
dst_app = firebase_admin.initialize_app(credentials.Certificate(json.loads(os.environ["FIREBASE_SA_PANEL"])), name="panel")
src, dst = firestore.client(app=src_app), firestore.client(app=dst_app)

print(f"Tryb: {TRYB}")
znalezione = 0
for u in src.collection("users").list_documents():
    dokumenty = list(u.collection("app").stream())
    if not dokumenty:
        continue
    znalezione += 1
    try:
        email = auth.get_user(u.id, app=src_app).email
    except auth.UserNotFoundError:
        print(f"! Konto {u.id} ma dane, ale nie istnieje w logowaniu starego projektu - pomijam")
        continue
    email_dst = (os.environ.get("EMAIL_PANEL") or email or "").strip()
    try:
        dst_uid = auth.get_user_by_email(email_dst, app=dst_app).uid
    except auth.UserNotFoundError:
        print(f"! W panelu wycen nie ma konta {email_dst}. Zaloguj się nim raz do panelu "
              f"albo uruchom migrację z EMAIL_PANEL ustawionym na adres, którym logujesz się do panelu.")
        sys.exit(1)

    print(f"Konto {email} -> panel: {email_dst}")
    for d in dokumenty:
        dane = d.to_dict() or {}
        opis = f"{len(dane.get('orders', []))} zleceń" if d.id == "state" else f"{len(dane)} pól"
        cel = dst.collection("users").document(dst_uid).collection("app").document(d.id)
        istnieje = cel.get().exists
        if TRYB == "sprawdz":
            print(f"  app/{d.id}: {opis}" + ("  (W PANELU JUŻ SĄ DANE - użyj 'nadpisz', jeśli na pewno)" if istnieje else ""))
            continue
        if istnieje and TRYB != "nadpisz":
            print(f"  app/{d.id}: POMINIĘTO - w panelu już są dane (tryb 'nadpisz' je zastąpi)")
            continue
        cel.set(dane)
        print(f"  app/{d.id}: skopiowano ({opis})")

if not znalezione:
    print("W starej bazie nie znaleziono żadnych danych tabeli zleceń.")
elif TRYB == "sprawdz":
    print("\nTo był podgląd - nic nie zostało skopiowane. Uruchom ponownie z trybem 'kopiuj'.")
else:
    print("\nGotowe. Zaloguj się do tabeli zleceń tym samym adresem i hasłem co do panelu wycen.")
