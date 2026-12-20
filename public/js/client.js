// Adds the A-Z and Z-A options to the sort menu of category pages.
// NodeBB's own click handler picks them up through `data-sort`.
$(window).on('action:ajaxify.end', function () {
  'use strict'

  if (!ajaxify.data || ajaxify.data.template.name !== 'category') return

  // Tag and author filters always use NodeBB's default order, so the title
  // sorts wouldn't do anything there.
  const params = utils.params()
  if (params.tag || params.author) return

  const $menu = $('[component="thread/sort"] ul.dropdown-menu')
  if (!$menu.length || $menu.find('[data-sort="a_z"]').length) return

  const current = ajaxify.data.sortOption

  require(['translator'], function (translator) {
    translator.translate('[[category-sort-by-title:a-z]]|[[category-sort-by-title:z-a]]', function (labels) {
      labels = labels.split('|')

      ;[['a_z', labels[0]], ['z_a', labels[1]]].forEach(function (sort) {
        const $item = $(
          '<li>' +
            '<a class="dropdown-item rounded-1 d-flex align-items-center gap-2" href="#" role="menuitem">' +
              '<span class="flex-grow-1"></span>' +
              '<i class="flex-shrink-0 fa fa-fw text-secondary"></i>' +
            '</a>' +
          '</li>'
        )
        $item.find('a').attr('data-sort', sort[0])
        $item.find('span').text(sort[1])
        $item.find('i').toggleClass('fa-check', current === sort[0])
        $menu.append($item)
      })
    })
  })
})
