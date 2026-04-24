(ns app.main
  (:gen-class)
  (:require [clojure.string :as str]
            [hyperlith.core :as h :refer [defaction defview]]))

;; ================================================================
;; HTML-in-Canvas Multi-Chart — server-driven via Hyperlith/Datastar
;;
;; Chart TYPE shifts based on slice count:
;;   count mod 5 -> [pie, bar, treemap, radar, donut]
;; Adding/removing slices deterministically changes the chart type.
;; ================================================================

;; ---- Static assets ----

(def hic-js
  (h/static-asset
    {:body         (h/load-resource "hic.js")
     :content-type "text/javascript"
     :compress?    true}))

(def css
  (h/static-css
    [["*, *::before, *::after"
      {:box-sizing :border-box
       :margin     0
       :padding    0}]

     [:body
      {:font-family "system-ui, -apple-system, sans-serif"
       :background  "#1a1a2e"
       :color       "#eee"
       :padding     :2rem}]

     [:.container
      {:max-width      "900px"
       :margin-inline  :auto}]

     [:h1 {:color "#e94560" :margin-bottom "0.5rem"}]
     [:h2 {:color "#e94560" :margin "1.5rem 0 0.5rem"}]

     [:.status
      {:padding       "0.75em 1em"
       :border-radius :8px
       :background    "#16213e"
       :border        "1px solid #0f3460"
       :margin-bottom :1.5rem
       :font-size     :0.9em}]

     [:.chart-type-badge
      {:display       :inline-block
       :padding       "0.3em 0.8em"
       :border-radius :20px
       :background    "#e94560"
       :color         :white
       :font-weight   :bold
       :font-size     :1.1em
       :margin        "0.5rem 0"}]

     ;; Chart canvas
     [:.chart-canvas
      {:border        "2px solid #e94560"
       :border-radius :8px
       :width         :500px
       :height        :420px
       :display       :block
       :margin        "1rem 0"
       :cursor        :pointer}]

     [:.chart-hint
      {:color         "#cbd5e1"
       :font-size     :0.9em
       :margin-bottom :0.5rem}]

     ;; Label styling (inside canvas children)
     [:.chart-label
      {:text-align   :center
       :max-width    "80px"
       :font-family  "system-ui, sans-serif"
       :color        :white
       :text-shadow  "0 1px 4px rgba(0,0,0,0.9)"
       :font-size    :13px
       :pointer-events :none}]

     [:.chart-val
      {:display     :block
       :font-size   :1.3em
       :font-weight :bold}]

     ;; Controls
     [:.controls
      {:background    "#16213e"
       :border        "1px solid #0f3460"
       :border-radius :8px
       :padding       :1.5rem
       :margin-top    :1rem}]

     [:.control-row
      {:display     :flex
       :gap         :0.75rem
       :align-items :center
       :flex-wrap   :wrap
       :margin      "0.5rem 0"}]

     [:button
      {:background    "#e94560"
       :color         :white
       :border        :none
       :padding       "0.5em 1.2em"
       :border-radius :4px
       :cursor        :pointer
       :font-size     :14px}]

     ["button:hover" {:background "#c73550"}]

     [:.chart-sequence
      {:display     :flex
       :gap         :0.5rem
       :flex-wrap   :wrap
       :margin-top  :0.5rem}]

     [:.seq-item
      {:padding       "0.25em 0.6em"
       :border-radius :12px
       :font-size     :0.8em
       :border        "1px solid #333"}]

     [:.seq-current
      {:background "#e94560"
       :color      :white
       :border-color "#e94560"
       :font-weight :bold}]

     ;; Code block
     [:pre
      {:background    "#0d1117"
       :padding       :1em
       :border-radius :6px
       :overflow-x    :auto
       :font-size     :12px
       :line-height   1.5
       :color         "#c9d1d9"
       :margin-top    :1rem}]]))

;; ---- Chart type logic ----

(def chart-types ["pie" "bar" "treemap" "radar" "donut"])

(def chart-labels
  {"pie"     "Pie Chart"
   "bar"     "Bar Chart"
   "treemap" "Treemap"
   "radar"   "Radar Chart"
   "donut"   "Donut Chart"})

(def chart-emoji
  {"pie" "🥧" "bar" "📊" "treemap" "🟩" "radar" "🕸️" "donut" "🍩"})

(defn chart-type-for-count
  "Deterministic chart type from slice count."
  [n]
  (let [;; offset so 3 (default) = pie
        idx (mod (- n 3) (count chart-types))]
    (chart-types (if (neg? idx) (+ idx (count chart-types)) idx))))

;; ---- Data ----

(def default-slices
  [{:id "apple"      :label "Apple"                :val 0.45 :color "tomato"}
   {:id "blackberry" :label "Blackberry / Bramble"  :val 0.35 :color "cornflowerblue"}
   {:id "durian"     :label "Durian"                :val 0.20 :color "gold"}])

(defn normalize-slices [slices]
  (let [total (reduce + 0.0 (map :val slices))]
    (if (pos? total)
      (mapv #(update % :val / total) slices)
      slices)))

;; ---- HTML label rendering (canvas children) ----

(defn chart-label [{:keys [id label val color]}]
  (let [pct (Math/round (* val 100.0))]
    [:div.chart-label
     {:id         id
      :data-id    id
      :data-val   (str (double val))
      :data-color color
      :role       "listitem"
      :tabindex   "0"
      :aria-label (str label ": " pct "%")}
     [:span.chart-val (str pct "%")]
     label]))

;; ---- Actions ----

(def fruit-names
  ["Mango" "Kiwi" "Papaya" "Lychee" "Guava"
   "Passionfruit" "Dragonfruit" "Starfruit"
   "Rambutan" "Jackfruit" "Kumquat" "Tamarind"
   "Persimmon" "Gooseberry" "Mulberry"])

(def fruit-colors
  ["#ff6b6b" "#4ecdc4" "#45b7d1" "#96ceb4"
   "#ffeaa7" "#dda0dd" "#98d8c8" "#f7dc6f"
   "#bb8fce" "#85c1e9" "#f1948a" "#82e0aa"
   "#d7bde2" "#f0b27a" "#aed6f1"])

(defaction handler-add-slice [{:keys [db]}]
  (let [n     (count (:slices @db))
        name  (nth fruit-names (mod n (count fruit-names)))
        color (nth fruit-colors (mod n (count fruit-colors)))
        id    (h/new-uid)]
    (swap! db update :slices conj
      {:id id :label name :val (+ 0.1 (rand 0.3)) :color color})))

(defaction handler-remove-slice [{:keys [db]}]
  (swap! db update :slices
    (fn [s] (if (> (count s) 1) (pop s) s))))

(defaction handler-remove-slice-by-id [{:keys [db] {:strs [id]} :query-params}]
  (when id
    (swap! db update :slices
      (fn [s]
        (if (> (count s) 1)
          (let [next-slices (vec (remove #(= id (:id %)) s))]
            (if (seq next-slices) next-slices s))
          s)))))

(defaction handler-reset [{:keys [db]}]
  (swap! db assoc :slices default-slices))

;; ---- View ----

(def shim-headers
  (h/html
    [:link#css {:rel "stylesheet" :type "text/css" :href css}]
    [:script {:defer true :src hic-js}]
    [:title nil "Multi-Chart HTML-in-Canvas — Hyperlith + Datastar"]
    [:meta {:content "Multi-chart HTML-in-Canvas demo" :name "description"}]))

(defview handler-home {:path "/" :shim-headers shim-headers}
  [{:keys [db]}]
  (let [slices     (normalize-slices (get @db :slices default-slices))
        n          (count slices)
        chart-type (chart-type-for-count n)]
    (h/html
      [:link#css {:rel "stylesheet" :type "text/css" :href css}]
      [:main#morph.container

       [:h1 "HTML-in-Canvas Multi-Chart"]

       [:div.status
        "Chart type shifts with slice count. "
        "Add/remove fruits to cycle through: pie → bar → treemap → radar → donut. "
        "All data is server-driven via SSE. Canvas renders client-side."]

       ;; Current chart type indicator
       [:div
        [:span.chart-type-badge nil
         (str (chart-emoji chart-type) " "
           (chart-labels chart-type)
           " (" n " slices)")]]

       [:p.chart-hint nil
        "Click a chart section to remove that fruit, or focus a label and press Enter/Delete. Chart changes animate locally; data still comes from the server."]

       ;; THE CANVAS — chart type as a data attribute
       ;; Server sets data-chart-type; client JS dispatches renderer
       [:canvas.chart-canvas
        {:id                 "chart"
         :layoutsubtree      "true"
         :width              500
         :height             420
         :role               "list"
         :aria-label         (str (chart-labels chart-type) " of fruit shares")
         :data-chart-type    chart-type
         :data-remove-url    handler-remove-slice-by-id
         :data-transition-ms 900
         :data-init          "window.__setupChartCanvas(el)"}

        ;; Canvas children — same data, different rendering per chart type
        (map chart-label slices)]

       ;; Controls
       [:h2 "Controls"]
       [:div.controls
        [:div.control-row
         [:button {:data-on:click (str "@post('" handler-add-slice "')")}
          "+ Add Fruit"]
         [:button {:data-on:click (str "@post('" handler-remove-slice "')")}
          "− Remove Last"]
         [:button {:data-on:click (str "@post('" handler-reset "')")}
          "↺ Reset (3)"]]

        ;; Chart type sequence indicator
        [:div.chart-sequence nil
         (for [i (range (max 1 (- n 2)) (+ n 4))]
           (let [ct (chart-type-for-count i)]
             [:span.seq-item
              (when (= i n) {:class "seq-current"})
              (str i ": " (chart-emoji ct) " " (chart-labels ct))]))]]

       ;; Explanation
       [:h2 "Architecture"]
       [:pre nil
        (str
          "Server (Clojure)          Client (Datastar + JS)\n"
          "─────────────────         ──────────────────────\n"
          "count = " n "                  data-chart-type=\"" chart-type "\"\n"
          "chart-type-for-count      __setupChartCanvas reads it\n"
          "  → \"" chart-type "\"              → dispatches to draw" (str/capitalize chart-type) "()\n"
          "\n"
          "Button click              @post('/action-hash')\n"
          "  → swap! atom              → SSE re-render\n"
          "  → refresh-all!            → idiomorph updates children\n"
          "                            → paint event fires\n"
          "                            → hic.js stages exit/enter animation\n"
          "                            → canvas redraws with new type\n"
          "\n"
          "Canvas section click        hic.js hit-tests current chart region\n"
          "  → POST remove?id=<id>       → targeted server-side removal\n"
          "\n"
          "Slice count → chart type (mod 5):\n"
          (str/join "\n"
            (for [i (range 1 11)]
              (let [ct (chart-type-for-count i)]
                (str "  " i " → " (chart-emoji ct) " " (chart-labels ct)
                  (when (= i n) " ← current"))))))]])))

;; ---- App lifecycle ----

(defn ctx-start []
  (let [db_ (atom {:slices default-slices})]
    (add-watch db_ :refresh-on-change (fn [& _] (h/refresh-all!)))
    {:db db_}))

(defn -main [& _]
  (h/start-app
    {:port           8091
     :max-refresh-ms 50
     :ctx-start      ctx-start
     :ctx-stop       (fn [_] nil)
     :csrf-secret    (h/env :csrf-secret)}))

(h/refresh-all!)

(comment
  (def app (-main))
  ((app :stop))
  ,)
