-- 빈자리 시제품: 의견 저장 테이블
-- Supabase > SQL Editor 에 그대로 붙여 넣고 Run

create table if not exists public.opinions (
  id bigint generated always as identity primary key,
  created_at timestamptz not null default now(),
  school text not null check (school in ('dgu','uiduk','sgj','handong','postech','sunlin')),
  cat text check (cat is null or cat in ('pharmacy','clinic','study','conv','daily','cafe','food','laundry','fun','gym')),
  kind text not null check (kind in ('후기','필요해요','불편해요')),
  zone text not null check (zone in ('정문 앞','기숙사 주변','원룸촌','상관없음')),
  time_band text check (time_band is null or char_length(time_band) <= 12),
  reason text check (reason is null or char_length(reason) <= 40),
  hidden boolean not null default false
);

-- 화면(브라우저)에서는 직접 읽고 쓰지 못하게 막고, 서버 함수만 접근
alter table public.opinions enable row level security;

create index if not exists opinions_school_idx on public.opinions (school, created_at desc);

-- 부적절한 의견 숨기기: Table Editor 에서 해당 줄의 hidden 을 true 로 바꾸면 집계에서 빠짐
-- 시연 전 초기화: delete from public.opinions;
